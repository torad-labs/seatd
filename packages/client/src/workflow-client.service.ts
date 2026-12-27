import type {
  WorkflowAckRequest,
  WorkflowAuth,
  WorkflowAuthProvider,
  WorkflowCallOptions,
  WorkflowClientOptions,
  WorkflowDeltasPage,
  WorkflowDeltasRequest,
  WorkflowJsonObject,
  WorkflowJsonValue,
  WorkflowProgramClient,
  WorkflowStreamDeltasOptions,
  WorkflowStreamDeltasRequest,
} from "./workflow-client.types.ts";
import {
  buildGovernanceMethods,
  buildManagementMethods,
  buildQueryMethods,
  buildRunMethods,
  type CallFn,
} from "./workflow-client-methods.service.ts";
import {
  DEFAULT_TIMEOUT_MS,
  exchangeWorkflowFrame,
  WorkflowClientError,
} from "./workflow-exchange.adapter.ts";

const DEFAULT_DELTA_LIMIT = 100;

function isObjectRecord(value: unknown): value is WorkflowJsonObject {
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

async function resolveAuth(auth: WorkflowAuthProvider): Promise<WorkflowAuth> {
  if (typeof auth === "function") {
    return await auth();
  }
  return auth;
}

function unwrapReply(response: unknown): WorkflowJsonValue {
  if (!isObjectRecord(response)) {
    throw new WorkflowClientError("protocol", "invalid workflow response");
  }
  if (response.ok !== true) {
    let message = "workflow request refused";
    if (typeof response.message === "string") {
      ({ message } = response);
    }
    throw new WorkflowClientError("refused", message);
  }
  return response.reply ?? null;
}

function parseDeltasPage(reply: unknown, fallbackThrough: number): WorkflowDeltasPage {
  if (!isObjectRecord(reply)) {
    throw new WorkflowClientError("protocol", "expected deltas page object");
  }
  const { deltas: rawDeltas, through: rawThrough, gaps: rawGaps, hasMore: rawHasMore } = reply;
  if (!Array.isArray(rawDeltas)) {
    throw new WorkflowClientError("protocol", "expected deltas page with deltas array");
  }
  const deltas = rawDeltas.filter(isObjectRecord);
  let through = fallbackThrough;
  if (typeof rawThrough === "number") {
    through = rawThrough;
  }
  let gaps: readonly WorkflowJsonObject[] | undefined;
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

function shouldStopPaging(page: WorkflowDeltasPage, cursor: number, limit: number): boolean {
  if (page.through <= cursor || page.hasMore === false) {
    return true;
  }
  return page.hasMore === undefined && page.deltas.length < limit;
}

interface PageStreamState {
  readonly deltas: WorkflowProgramClient["deltas"];
  readonly ack: WorkflowProgramClient["ack"];
  readonly limit: number;
  readonly shouldAck: boolean;
  readonly callOptions: WorkflowCallOptions;
}

async function* nextDeltaPage(
  request: WorkflowStreamDeltasRequest,
  cursor: number,
  state: PageStreamState,
): AsyncGenerator<WorkflowDeltasPage, void, void> {
  const page = await state.deltas(
    {
      id: request.id,
      subscriber: request.subscriber,
      revision: request.revision,
      after: cursor,
      limit: state.limit,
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
  fields: WorkflowJsonObject,
  credentials: WorkflowAuth,
): WorkflowJsonObject {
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
function connectWorkflows(
  socketPath: string,
  auth: WorkflowAuthProvider,
  clientOptions: WorkflowClientOptions = {},
): WorkflowProgramClient {
  const call: CallFn = async (
    action: string,
    fields: WorkflowJsonObject = {},
    options: WorkflowCallOptions = {},
  ): Promise<WorkflowJsonValue> => {
    const signal = combinedSignal(clientOptions.signal, options.signal);
    const timeoutMs = options.timeoutMs ?? clientOptions.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (signal?.aborted === true) {
      throw new WorkflowClientError("aborted", "workflow request aborted");
    }
    const request = buildWireRequest(action, fields, await resolveAuth(auth));
    const callOptions: WorkflowCallOptions = { timeoutMs, ...(signal !== undefined && { signal }) };
    return unwrapReply(
      await exchangeWorkflowFrame(socketPath, request, callOptions, clientOptions.transport),
    );
  };

  async function deltas(
    request: WorkflowDeltasRequest,
    options?: WorkflowCallOptions,
  ): Promise<WorkflowDeltasPage> {
    return parseDeltasPage(await call("deltas", { ...request }, options), request.after);
  }

  function ack(request: WorkflowAckRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue> {
    return call("ack", { ...request }, options);
  }

  function streamDeltas(
    request: WorkflowStreamDeltasRequest,
    options: WorkflowStreamDeltasOptions = {},
  ): AsyncGenerator<WorkflowDeltasPage, void, void> {
    const callOptions: WorkflowCallOptions = {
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

  const runs = buildRunMethods(call);
  return {
    socketPath,
    call,
    ...runs,
    reconcile: runs.recover,
    ...buildManagementMethods(call),
    ...buildQueryMethods(call),
    ...buildGovernanceMethods(call),
    deltas,
    streamDeltas,
    ack,
  };
}

export { connectWorkflows };
