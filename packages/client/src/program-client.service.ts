import type {
  ProgramAckRequest,
  ProgramAuth,
  ProgramAuthProvider,
  ProgramCallOptions,
  ProgramClient,
  ProgramClientOptions,
  ProgramDeltasPage,
  ProgramDeltasRequest,
  ProgramJsonObject,
  ProgramJsonValue,
  ProgramStreamDeltasOptions,
  ProgramStreamDeltasRequest,
} from "./program-client.types.ts";
import {
  buildGovernanceMethods,
  buildManagementMethods,
  buildQueryMethods,
  buildRunMethods,
  type CallFn,
} from "./program-client-methods.service.ts";
import { DEFAULT_TIMEOUT_MS, exchangeProgramFrame, ProgramClientError } from "./program-exchange.adapter.ts";

const DEFAULT_DELTA_LIMIT = 100;

function isObjectRecord(value: unknown): value is ProgramJsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function combinedSignal(
  primary: AbortSignal | undefined,
  secondary: AbortSignal | undefined,
): AbortSignal | undefined {
  if (primary === undefined) {
    return secondary;
  }
  if (secondary === undefined) {
    return primary;
  }
  return AbortSignal.any([primary, secondary]);
}

async function resolveAuth(auth: ProgramAuthProvider): Promise<ProgramAuth> {
  if (typeof auth === "function") {
    return await auth();
  }
  return auth;
}

function unwrapReply(response: unknown): ProgramJsonValue {
  if (!isObjectRecord(response)) {
    throw new ProgramClientError("protocol", "invalid workflow response");
  }
  if (response.ok !== true) {
    let message = "workflow request refused";
    if (typeof response.message === "string") {
      ({ message } = response);
    }
    throw new ProgramClientError("refused", message);
  }
  return response.reply ?? null;
}

function parseDeltasPage(reply: unknown, fallbackThrough: number): ProgramDeltasPage {
  if (!isObjectRecord(reply)) {
    throw new ProgramClientError("protocol", "expected deltas page object");
  }
  const { deltas: rawDeltas, through: rawThrough, gaps: rawGaps, hasMore: rawHasMore } = reply;
  if (!Array.isArray(rawDeltas)) {
    throw new ProgramClientError("protocol", "expected deltas page with deltas array");
  }
  const deltas = rawDeltas.filter(isObjectRecord);
  let through = fallbackThrough;
  if (typeof rawThrough === "number") {
    through = rawThrough;
  }
  let gaps: readonly ProgramJsonObject[] | undefined;
  if (Array.isArray(rawGaps)) {
    gaps = rawGaps.filter(isObjectRecord);
  }
  if (isObjectRecord(reply.gap)) {
    gaps = [...(gaps ?? []), reply.gap];
  }
  let hasMore: boolean | undefined;
  if (typeof rawHasMore === "boolean") {
    hasMore = rawHasMore;
  }
  return {
    deltas,
    through,
    ...(gaps !== undefined && { gaps }),
    ...(hasMore !== undefined && { hasMore }),
  };
}

function shouldStopPaging(page: ProgramDeltasPage, cursor: number, limit: number): boolean {
  if (page.through <= cursor || page.hasMore === false) {
    return true;
  }
  return page.hasMore === undefined && page.deltas.length < limit;
}

interface PageStreamState {
  readonly deltas: ProgramClient["deltas"];
  readonly ack: ProgramClient["ack"];
  readonly limit: number;
  readonly shouldAck: boolean;
  readonly callOptions: ProgramCallOptions;
}

async function* nextDeltaPage(
  request: ProgramStreamDeltasRequest,
  cursor: number,
  state: PageStreamState,
): AsyncGenerator<ProgramDeltasPage, void, void> {
  const page = await state.deltas(
    {
      id: request.id,
      subscriber: request.subscriber,
      revision: request.revision,
      after: cursor,
      limit: state.limit,
      ...(request.slotId !== undefined && { slotId: request.slotId }),
    },
    state.callOptions,
  );
  if (page.deltas.length === 0 && (page.gaps === undefined || page.gaps.length === 0)) {
    return;
  }
  yield page;
  // A consumer must explicitly reconcile a skipped range before acknowledging it.
  if (page.gaps !== undefined && page.gaps.length > 0) {
    return;
  }
  if (state.shouldAck && page.through > cursor) {
    await state.ack(
      {
        id: request.id,
        subscriber: request.subscriber,
        revision: request.revision,
        through: page.through,
        ...(request.slotId !== undefined && { slotId: request.slotId }),
      },
      state.callOptions,
    );
  }
  if (!shouldStopPaging(page, cursor, state.limit)) {
    yield* nextDeltaPage(request, page.through, state);
  }
}

function buildWireRequest(
  action: string,
  fields: ProgramJsonObject,
  credentials: ProgramAuth,
): ProgramJsonObject {
  const safeFields = Object.fromEntries(
    Object.entries(fields).filter(([key]) => key !== "token" && key !== "role" && key !== "action"),
  );
  return {
    ...safeFields,
    action,
    token: credentials.token,
    ...(credentials.role !== undefined && { role: credentials.role }),
  };
}

/**
 * Creates a typed client for the program channel on `seatd.sock` covering all program, choice, tap-delta,
 * and awakeable operations with clean timeout and abort handling.
 */
function connectPrograms(
  socketPath: string,
  auth: ProgramAuthProvider,
  clientOptions: ProgramClientOptions = {},
): ProgramClient {
  const call: CallFn = async (
    action: string,
    fields: ProgramJsonObject = {},
    options: ProgramCallOptions = {},
  ): Promise<ProgramJsonValue> => {
    const signal = combinedSignal(clientOptions.signal, options.signal);
    const timeoutMs = options.timeoutMs ?? clientOptions.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (signal?.aborted === true) {
      throw new ProgramClientError("aborted", "workflow request aborted");
    }
    const request = buildWireRequest(action, fields, await resolveAuth(auth));
    const callOptions: ProgramCallOptions = { timeoutMs, ...(signal !== undefined && { signal }) };
    return unwrapReply(await exchangeProgramFrame(socketPath, request, callOptions, clientOptions.transport));
  };

  async function deltas(
    request: ProgramDeltasRequest,
    options?: ProgramCallOptions,
  ): Promise<ProgramDeltasPage> {
    return parseDeltasPage(await call("deltas", { ...request }, options), request.after);
  }

  function ack(request: ProgramAckRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue> {
    return call("ack", { ...request }, options);
  }

  function streamDeltas(
    request: ProgramStreamDeltasRequest,
    options: ProgramStreamDeltasOptions = {},
  ): AsyncGenerator<ProgramDeltasPage, void, void> {
    const callOptions: ProgramCallOptions = {
      ...(options.timeoutMs !== undefined && { timeoutMs: options.timeoutMs }),
      ...(options.signal !== undefined && { signal: options.signal }),
    };
    return nextDeltaPage(request, request.after ?? 0, {
      deltas,
      ack,
      limit: options.limit ?? DEFAULT_DELTA_LIMIT,
      shouldAck: options.shouldAck === true,
      callOptions,
    });
  }

  return {
    socketPath,
    call,
    ...buildRunMethods(call),
    ...buildManagementMethods(call),
    ...buildQueryMethods(call),
    ...buildGovernanceMethods(call),
    deltas,
    streamDeltas,
    ack,
  };
}

export { connectPrograms, connectPrograms as connectWorkflows };
