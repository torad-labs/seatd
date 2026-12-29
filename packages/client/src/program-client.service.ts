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

/** The most positions the daemon puts in one page. */
const DEFAULT_DELTA_LIMIT = 64;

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

function parseDeltasPage(reply: unknown): ProgramDeltasPage {
  if (!isObjectRecord(reply)) {
    throw new ProgramClientError("protocol", "expected deltas page object");
  }
  const { deltas: rawDeltas, through, head, gaps: rawGaps } = reply;
  if (!Array.isArray(rawDeltas)) {
    throw new ProgramClientError("protocol", "expected deltas page with deltas array");
  }
  if (typeof through !== "number" || typeof head !== "number") {
    throw new ProgramClientError("protocol", "expected deltas page with through and head positions");
  }
  const deltas = rawDeltas.filter(isObjectRecord);
  let gaps: readonly ProgramJsonObject[] | undefined;
  if (Array.isArray(rawGaps)) {
    gaps = rawGaps.filter(isObjectRecord);
  }
  if (isObjectRecord(reply.gap)) {
    gaps = [...(gaps ?? []), reply.gap];
  }
  return {
    deltas,
    through,
    head,
    ...(gaps !== undefined && { gaps }),
  };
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
  if (page.through <= cursor) {
    return;
  }
  // A page can be empty and still move on: its positions held only changes this reader may not see.
  yield page;
  // A consumer must explicitly reconcile a skipped range before acknowledging it.
  if (page.gaps !== undefined && page.gaps.length > 0) {
    return;
  }
  if (state.shouldAck) {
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
  if (page.through < page.head) {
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
    return parseDeltasPage(await call("deltas", { ...request }, options));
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
