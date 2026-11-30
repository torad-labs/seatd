import { modelSwitchesOf } from "@seatd/protocol/verb-pipe-seat-results";
import type { DesktopRecord, DesktopStartSession, Every, StartSessionEnforcer } from "./pipe-desktop.port.ts";
import { initialActiveSwitchOf, initialProgramOf } from "./pipe-model-switch.policy.ts";
import type { Insertion } from "./pipe-relay.service.ts";
import { describeError } from "./pipe-relay-framing.policy.ts";
import type { Registration } from "./pipe-run.types.ts";
import { raceWithTimeout } from "./pipe-stream-drain.service.ts";

/*
 * Native-Claude passthrough `start_session` model/effort enforcement for Desktop pipe seats: observes child
 * `control_request(mcp_message)` lines for `ccd_session.start_session` when running native `claude` (skipped
 * while an ACP translator stands in, since `--acp` enforces inline), intercepts Desktop's `control_response`,
 * runs the bridge's `start_session` enforcer over the same stdio channel with bounded timeouts so a hung
 * Desktop RPC cannot permanently wedge native Claude, guards reinserts against stale child generations, and
 * syncs active state only when a model swap actually commits.
 */

/** The `ccd_session` tools whose calls the enforcer reads Desktop's answer to. */
const ENFORCED_TOOLS = ["start_session", "dismiss_task"] as const;
/** Request ids of the calls this launcher makes to Desktop itself: the program never asked them, so never hears them. */
const SYNTHETIC_REQUEST_PREFIX = "seatd-pipe-model-";
const SYNTHETIC_CALL_TIMEOUT_MS = 10_000;
const ENFORCEMENT_TIMEOUT_MS = 30_000;

interface StartSessionInterceptor {
  onChildLine(line: string): void;
  tryInterceptStdin(line: string): boolean;
  bindInsert(insert: (line: string, isCurrent?: () => boolean) => Promise<Insertion>): void;
  forwardMcp(
    serverName: string,
    message: DesktopRecord,
    options?: { readonly timeoutMs?: number },
  ): Promise<DesktopRecord | undefined>;
  setActive(isActive: boolean): void;
  stop(): void;
}

interface PendingStartCall {
  readonly serverName: string;
  readonly message: DesktopRecord;
  readonly generation: number;
}

interface InterceptorState {
  readonly bridge: DesktopStartSession;
  writeToDesktop(line: string): void;
  readonly onError: ((line: string) => void) | undefined;
  uuid(): string;
  sleep(milliseconds: number): Promise<void>;
  readonly syntheticCallTimeoutMs: number;
  readonly enforcementTimeoutMs: number;
  readonly activeTimers: Set<ReturnType<typeof setTimeout>>;
  readonly pendingStarts: Map<string, PendingStartCall>;
  readonly syntheticCalls: Map<string, PromiseWithResolvers<DesktopRecord | undefined>>;
  insertToChild: ((line: string, isCurrent?: () => boolean) => Promise<Insertion>) | undefined;
  enforcer: StartSessionEnforcer | undefined;
  generation: number;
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
    state.pendingStarts.set(requestId, { serverName, message, generation: state.generation });
  }
}

async function sendSyntheticMcp(
  state: InterceptorState,
  serverName: string,
  message: DesktopRecord,
  options?: { readonly timeoutMs?: number },
): Promise<DesktopRecord | undefined> {
  if (state.isStopped) {
    return undefined;
  }
  const timeoutMs = options?.timeoutMs ?? state.syntheticCallTimeoutMs;
  const requestId = `${SYNTHETIC_REQUEST_PREFIX}${state.uuid()}`;
  const deferred = Promise.withResolvers<DesktopRecord | undefined>();
  state.syntheticCalls.set(requestId, deferred);
  state.writeToDesktop(JSON.stringify(state.bridge.mcpMessageRequest(requestId, { serverName, message })));
  const outcome = await raceWithTimeout(deferred.promise, timeoutMs, state.activeTimers);
  if (outcome.kind === "timeout") {
    state.syntheticCalls.delete(requestId);
    state.onError?.(`seatd-pipe: synthetic Desktop MCP call ${requestId} timed out after ${timeoutMs}ms`);
    return undefined;
  }
  return outcome.value;
}

/** Hands Desktop's answer to the call still waiting for it; one that gave up has it dropped all the same. */
function resolveSyntheticResponse(state: InterceptorState, requestId: string, response: DesktopRecord): void {
  const pending = state.syntheticCalls.get(requestId);
  if (pending === undefined) {
    return;
  }
  state.syntheticCalls.delete(requestId);
  const inner = state.bridge.recordField(response, "response");
  pending.resolve(state.bridge.recordField(inner, "mcp_response"));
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
      const enforced = await raceWithTimeout(
        state.enforcer.afterCall({ serverName, message, reply: mcpReply }),
        state.enforcementTimeoutMs,
        state.activeTimers,
      );
      if (enforced.kind === "timeout") {
        state.onError?.(
          `seatd-pipe: start_session enforcement timed out after ${state.enforcementTimeoutMs}ms; forwarding original reply`,
        );
      } else if (enforced.value !== mcpReply) {
        outgoing = JSON.stringify({
          ...parsed,
          response: {
            ...response,
            response: { ...inner, ...state.bridge.wireObject([["mcp_response", enforced.value]]) },
          },
        });
      }
    } catch (error: unknown) {
      state.onError?.(`seatd-pipe: start_session enforcement failed: ${describeError(error)}`);
    }
  }
  if (state.isStopped || state.generation !== pending.generation || state.insertToChild === undefined) {
    return;
  }
  await state.insertToChild(
    outgoing,
    (): boolean => !state.isStopped && state.generation === pending.generation,
  );
}

function interceptStdinControlResponse(state: InterceptorState, line: string): boolean {
  if (!line.includes(SYNTHETIC_REQUEST_PREFIX) && (state.isStopped || state.pendingStarts.size === 0)) {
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
  if (requestId.startsWith(SYNTHETIC_REQUEST_PREFIX)) {
    resolveSyntheticResponse(state, requestId, response);
    return true;
  }
  if (state.isStopped) {
    return false;
  }
  const pending = state.pendingStarts.get(requestId);
  if (pending === undefined || state.insertToChild === undefined) {
    return false;
  }
  state.pendingStarts.delete(requestId);
  if (pending.generation !== state.generation) {
    return true;
  }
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
  readonly syntheticCallTimeoutMs?: number;
  readonly enforcementTimeoutMs?: number;
}

function createStartSessionInterceptor(options: InterceptorOptions): StartSessionInterceptor {
  const state: InterceptorState = {
    bridge: options.bridge,
    writeToDesktop: options.writeToDesktop,
    onError: options.onError,
    uuid: options.uuid ?? ((): string => crypto.randomUUID()),
    sleep: options.sleep ?? ((milliseconds: number): Promise<void> => Bun.sleep(milliseconds)),
    syntheticCallTimeoutMs: options.syntheticCallTimeoutMs ?? SYNTHETIC_CALL_TIMEOUT_MS,
    enforcementTimeoutMs: options.enforcementTimeoutMs ?? ENFORCEMENT_TIMEOUT_MS,
    activeTimers: new Set(),
    pendingStarts: new Map(),
    syntheticCalls: new Map(),
    insertToChild: undefined,
    enforcer: undefined,
    generation: 0,
    isActive: options.isInitiallyActive,
    isStopped: false,
  };
  state.enforcer = options.bridge.createStartSessionEnforcer({
    forward: (serverName: string, message: DesktopRecord): Promise<DesktopRecord | undefined> =>
      sendSyntheticMcp(state, serverName, message),
    sleep: state.sleep,
    every: options.every,
  });
  return {
    onChildLine: (line: string): void => observeChildLine(state, line),
    tryInterceptStdin: (line: string): boolean => interceptStdinControlResponse(state, line),
    bindInsert: (insert: (line: string, isCurrent?: () => boolean) => Promise<Insertion>): void => {
      state.insertToChild = insert;
    },
    forwardMcp: (
      serverName: string,
      message: DesktopRecord,
      callOptions?: { readonly timeoutMs?: number },
    ): Promise<DesktopRecord | undefined> => sendSyntheticMcp(state, serverName, message, callOptions),
    setActive: (isActive: boolean): void => {
      state.generation += 1;
      state.isActive = isActive;
      state.pendingStarts.clear();
    },
    stop: (): void => {
      state.isStopped = true;
      state.enforcer?.close();
      state.pendingStarts.clear();
      for (const timer of state.activeTimers) {
        clearTimeout(timer);
      }
      state.activeTimers.clear();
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
  return createStartSessionInterceptor({ ...options, isInitiallyActive });
}

export type { StartSessionInterceptor };
export { createRegistrationStartSessionInterceptor, createStartSessionInterceptor };
