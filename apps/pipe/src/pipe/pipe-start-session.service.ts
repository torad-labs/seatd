import { switchForModel } from "@seatd/pipe-plan/model-switch";
import { modelSwitchesOf } from "@seatd/protocol/verb-pipe-seat-results";
import type {
  DesktopMessageForwarder,
  DesktopRecord,
  DesktopStartSession,
  Every,
  StartSessionEnforcer,
} from "./pipe-desktop.port.ts";
import { initialActiveSwitchOf, initialProgramOf, modelOfControlLine } from "./pipe-model-switch.policy.ts";
import type { Insertion } from "./pipe-relay.service.ts";
import { describeError } from "./pipe-relay-framing.policy.ts";
import type { Registration } from "./pipe-run.types.ts";

/*
 * Native-Claude passthrough `start_session` model/effort enforcement for Desktop pipe seats: observes child
 * `control_request(mcp_message)` lines for `ccd_session.start_session` when running native `claude` (skipped
 * while an ACP translator stands in, since `--acp` enforces inline), intercepts Desktop's `control_response`,
 * runs the bridge's `start_session` enforcer over the same stdio channel, and reinserts the finalized reply into
 * stdin. The enforcer also keeps proposals and their dismissals, and reaches Desktop over the same channel when the
 * user starts a proposal's card while this session is idle.
 */

/** The `ccd_session` tools whose calls the enforcer reads Desktop's answer to. */
const ENFORCED_TOOLS = ["start_session", "dismiss_task"] as const;

interface StartSessionInterceptor {
  onChildLine(line: string): void;
  tryInterceptStdin(line: string): boolean;
  bindInsert(insert: (line: string) => Promise<Insertion>): void;
  setActive(isActive: boolean): void;
  stop(): void;
}

interface PendingStartCall {
  readonly serverName: string;
  readonly message: DesktopRecord;
}

interface InterceptorState {
  readonly bridge: DesktopStartSession;
  writeToDesktop(line: string): void;
  readonly onError: ((line: string) => void) | undefined;
  uuid(): string;
  sleep(milliseconds: number): Promise<void>;
  readonly pendingStarts: Map<string, PendingStartCall>;
  readonly syntheticCalls: Map<string, PromiseWithResolvers<DesktopRecord | undefined>>;
  insertToChild: ((line: string) => Promise<Insertion>) | undefined;
  enforcer: StartSessionEnforcer | undefined;
  isActive: boolean;
  isStopped: boolean;
}

function parseJsonLine(bridge: DesktopStartSession, line: string): DesktopRecord | undefined {
  try {
    const parsed: unknown = JSON.parse(line);
    if (bridge.isJsonRecord(parsed)) {
      return parsed;
    }
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
  return undefined;
}

function observeChildLine(state: InterceptorState, line: string): void {
  if (!state.isActive || state.isStopped || !ENFORCED_TOOLS.some((tool) => line.includes(tool))) {
    return;
  }
  const parsed = parseJsonLine(state.bridge, line);
  if (state.bridge.stringField(parsed, "type") !== "control_request") {
    return;
  }
  const requestId = state.bridge.stringField(parsed, "request_id");
  const request = state.bridge.recordField(parsed, "request");
  if (requestId === undefined || state.bridge.stringField(request, "subtype") !== "mcp_message") {
    return;
  }
  const serverName = state.bridge.stringField(request, "server_name");
  const message = state.bridge.recordField(request, "message");
  if (serverName === undefined || message === undefined) {
    return;
  }
  if (state.bridge.isEnforcerCall(serverName, message)) {
    state.pendingStarts.set(requestId, { serverName, message });
  }
}

function forwardSynthetic(state: InterceptorState): DesktopMessageForwarder {
  return (serverName: string, message: DesktopRecord): Promise<DesktopRecord | undefined> => {
    if (state.isStopped) {
      return Promise.resolve(undefined);
    }
    const requestId = `seatd-pipe-model-${state.uuid()}`;
    const deferred = Promise.withResolvers<DesktopRecord | undefined>();
    state.syntheticCalls.set(requestId, deferred);
    state.writeToDesktop(JSON.stringify(state.bridge.mcpMessageRequest(requestId, { serverName, message })));
    return deferred.promise;
  };
}

function resolveSyntheticResponse(
  state: InterceptorState,
  requestId: string,
  response: DesktopRecord,
): boolean {
  const pending = state.syntheticCalls.get(requestId);
  if (pending === undefined) {
    return false;
  }
  state.syntheticCalls.delete(requestId);
  const inner = state.bridge.recordField(response, "response");
  pending.resolve(state.bridge.recordField(inner, "mcp_response"));
  return true;
}

async function finishInterceptedStart(
  state: InterceptorState,
  options: {
    readonly parsed: DesktopRecord;
    readonly response: DesktopRecord;
    readonly pending: PendingStartCall;
    readonly rawLine: string;
  },
): Promise<void> {
  const { parsed, response, pending, rawLine } = options;
  const inner = state.bridge.recordField(response, "response");
  const mcpReply = state.bridge.recordField(inner, "mcp_response");
  let outgoing = rawLine;
  if (mcpReply !== undefined && state.enforcer !== undefined) {
    try {
      const { serverName, message } = pending;
      const enforced = await state.enforcer.afterCall({ serverName, message, reply: mcpReply });
      if (enforced !== mcpReply) {
        outgoing = JSON.stringify({
          ...parsed,
          response: {
            ...response,
            response: { ...inner, ...state.bridge.wireObject([["mcp_response", enforced]]) },
          },
        });
      }
    } catch (error: unknown) {
      state.onError?.(`seatd-pipe: start_session enforcement failed: ${describeError(error)}`);
    }
  }
  if (!state.isStopped && state.insertToChild !== undefined) {
    await state.insertToChild(outgoing);
  }
}

function interceptStdinControlResponse(state: InterceptorState, line: string): boolean {
  if (state.isStopped || (state.syntheticCalls.size === 0 && state.pendingStarts.size === 0)) {
    return false;
  }
  const parsed = parseJsonLine(state.bridge, line);
  if (state.bridge.stringField(parsed, "type") !== "control_response") {
    return false;
  }
  const response = state.bridge.recordField(parsed, "response");
  const requestId = state.bridge.stringField(response, "request_id");
  if (response === undefined || requestId === undefined) {
    return false;
  }
  if (resolveSyntheticResponse(state, requestId, response)) {
    return true;
  }
  const pending = state.pendingStarts.get(requestId);
  if (pending === undefined || state.insertToChild === undefined) {
    return false;
  }
  state.pendingStarts.delete(requestId);
  void finishInterceptedStart(state, { parsed: parsed ?? {}, response, pending, rawLine: line }).catch(
    (error: unknown) => {
      state.onError?.(`seatd-pipe: start_session response insert failed: ${describeError(error)}`);
    },
  );
  return true;
}

/** Creates an inline `start_session` model/effort enforcer for native Claude Desktop pipe seats. */
interface InterceptorOptions {
  readonly bridge: DesktopStartSession;
  writeToDesktop(line: string): void;
  onError?(line: string): void;
  readonly isInitiallyActive: boolean;
  uuid?(): string;
  sleep?(milliseconds: number): Promise<void>;
  readonly every?: Every;
}

function createStartSessionInterceptor(options: InterceptorOptions): StartSessionInterceptor {
  const state: InterceptorState = {
    bridge: options.bridge,
    writeToDesktop: options.writeToDesktop,
    onError: options.onError,
    uuid: options.uuid ?? ((): string => crypto.randomUUID()),
    sleep: options.sleep ?? ((milliseconds: number): Promise<void> => Bun.sleep(milliseconds)),
    pendingStarts: new Map(),
    syntheticCalls: new Map(),
    insertToChild: undefined,
    enforcer: undefined,
    isActive: options.isInitiallyActive,
    isStopped: false,
  };
  state.enforcer = options.bridge.createStartSessionEnforcer({
    forward: forwardSynthetic(state),
    sleep: state.sleep,
    every: options.every,
  });
  return {
    onChildLine: (line: string): void => observeChildLine(state, line),
    tryInterceptStdin: (line: string): boolean => interceptStdinControlResponse(state, line),
    bindInsert: (insert: (line: string) => Promise<Insertion>): void => {
      state.insertToChild = insert;
    },
    setActive: (isActive: boolean): void => {
      state.isActive = isActive;
      if (!isActive) {
        state.pendingStarts.clear();
      }
    },
    stop: (): void => {
      state.isStopped = true;
      state.enforcer?.close();
      state.pendingStarts.clear();
      for (const deferred of state.syntheticCalls.values()) {
        deferred.resolve(undefined);
      }
      state.syntheticCalls.clear();
    },
  };
}

/** Creates a `start_session` interceptor pre-configured to track native vs translator mode for `registration`. */
function createRegistrationStartSessionInterceptor(
  registration: Registration,
  options: Pick<InterceptorOptions, "bridge" | "writeToDesktop" | "onError">,
): StartSessionInterceptor {
  const switches = modelSwitchesOf(registration.plan);
  const [firstSwitch] = switches;
  let isInitiallyActive = true;
  if (firstSwitch !== undefined) {
    const initial = initialProgramOf({
      executable: registration.executable,
      args: registration.args,
      standInFlag: firstSwitch.standInFlag,
    });
    isInitiallyActive = initialActiveSwitchOf(switches, initial) === undefined;
  }
  const inner = createStartSessionInterceptor({ ...options, isInitiallyActive });
  return {
    ...inner,
    tryInterceptStdin: (line: string): boolean => {
      const model = modelOfControlLine(line);
      if (model !== undefined) {
        inner.setActive(switchForModel(switches, model) === undefined);
      }
      return inner.tryInterceptStdin(line);
    },
  };
}

export type { StartSessionInterceptor };
export { createRegistrationStartSessionInterceptor, createStartSessionInterceptor };
