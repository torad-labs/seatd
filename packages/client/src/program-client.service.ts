import type {
  ProgramAckRequest,
  ProgramAuth,
  ProgramCallOptions,
  ProgramClient,
  ProgramClientOptions,
  ProgramDeltasPage,
  ProgramDeltasRequest,
  ProgramJsonObject,
  ProgramJsonValue,
} from "./program-client.types.ts";
import { buildActionMethods, type CallFn } from "./program-client-methods.service.ts";
import { DEFAULT_TIMEOUT_MS, exchangeProgramFrame, ProgramClientError } from "./program-exchange.adapter.ts";

function isObjectRecord(value: unknown): value is ProgramJsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
  const { deltas: rawDeltas, through, head, gap } = reply;
  if (!Array.isArray(rawDeltas)) {
    throw new ProgramClientError("protocol", "expected deltas page with deltas array");
  }
  if (typeof through !== "number" || typeof head !== "number") {
    throw new ProgramClientError("protocol", "expected deltas page with through and head positions");
  }
  const deltas = rawDeltas.filter(isObjectRecord);
  return {
    deltas,
    through,
    head,
    ...(isObjectRecord(gap) && { gaps: [gap] }),
  };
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

const BLOCKING_PROGRAM_ACTIONS = new Set([
  "run",
  "batch",
  "reconcile",
  "recover",
  "take",
  "cancel",
  "trigger",
]);

function isBlockingProgramAction(action: string): boolean {
  return BLOCKING_PROGRAM_ACTIONS.has(action);
}

/**
 * Creates a typed client for the program channel on `seatd.sock` covering all program, choice, tap-delta,
 * and awakeable operations with clean timeout and abort handling.
 */
function connectPrograms(
  socketPath: string,
  auth: ProgramAuth,
  clientOptions: ProgramClientOptions = {},
): ProgramClient {
  const call: CallFn = async (
    action: string,
    fields: ProgramJsonObject = {},
    options: ProgramCallOptions = {},
  ): Promise<ProgramJsonValue> => {
    const signal = AbortSignal.any(
      [clientOptions.signal, options.signal].filter((given) => given !== undefined),
    );
    let defaultTimeout = DEFAULT_TIMEOUT_MS;
    if (isBlockingProgramAction(action)) {
      defaultTimeout = 0;
    }
    const timeoutMs = options.timeoutMs ?? clientOptions.timeoutMs ?? defaultTimeout;
    if (signal.aborted) {
      throw new ProgramClientError("aborted", "workflow request aborted");
    }
    const request = buildWireRequest(action, fields, auth);
    return unwrapReply(await exchangeProgramFrame(socketPath, request, { timeoutMs, signal }));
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

  return {
    socketPath,
    call,
    ...buildActionMethods(call),
    deltas,
    ack,
  };
}

export { connectPrograms, connectPrograms as connectWorkflows };
