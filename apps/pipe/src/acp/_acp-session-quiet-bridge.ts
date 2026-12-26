import { DESKTOP_HOOKS } from "./_acp-desktop-hook.ts";
import type { JsonRecord, SdkBridgeHandle, SdkBridgeOptions } from "./acp.types.ts";
import { describeError } from "./acp-error.policy.ts";

/*
 * Desktop's SDK bridge as the quiet model's `agy` reaches it: the session starts the bridge with Desktop's
 * `ccd_session` server, and `agy` calling `start_session` on it is the bridge asking the session to approve the call
 * (`approveCall`, `approveDesktopCall`), with the call's abort signal, which aborts when `agy` hangs up. That is the
 * edge the loopback HTTP server (`acp-mcp-bridge.adapter.ts`) stands at, so the model calls it there and goes no
 * further: what Desktop's server then does with an approved call is not the session's state.
 */

const SERVER = "ccd_session";
/** The bridge's address as `agy` is handed it; nothing listens there, as `agy` here calls the session directly. */
const URL_PREFIX = "http://127.0.0.1:9/mcp";

interface StartSessionCall {
  /** The launch of `agy` that made the call: its exit hangs the call up. */
  readonly launch: number;
  readonly controller: AbortController;
  isSettled: boolean;
}

interface QuietBridge {
  options: SdkBridgeOptions | undefined;
  readonly calls: StartSessionCall[];
  /** What went wrong in an approval: it is never to throw. */
  readonly failures: string[];
  serial: number;
  /** The session's `startSdkBridge`: keeps what the session asks of the bridge. */
  start(options: SdkBridgeOptions): Promise<SdkBridgeHandle>;
}

function createQuietBridge(): QuietBridge {
  const bridge: QuietBridge = {
    options: undefined,
    calls: [],
    failures: [],
    serial: 0,
    start: (options: SdkBridgeOptions): Promise<SdkBridgeHandle> => {
      bridge.options = options;
      return Promise.resolve({
        urlPrefix: URL_PREFIX,
        token: "quiet-bridge-token",
        close: (): void => undefined,
      });
    },
  };
  return bridge;
}

/** What Desktop's `initialize` says of its SDK servers: `ccd_session`, with the manifest it captured ahead, and its hook. */
function sdkServersOfInitialize(): JsonRecord {
  return {
    hooks: DESKTOP_HOOKS,
    sdkMcpServers: [SERVER],
    sdkMcpServerManifests: {
      [SERVER]: {
        initializeResult: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          serverInfo: { name: SERVER, version: "1" },
        },
        toolsListResult: { tools: [] },
      },
    },
  };
}

/** `agy`'s launch `launch` calls `start_session` for a place of its own, made up, through the bridge. */
function callStartSession(bridge: QuietBridge, launch: number): void {
  const approve = bridge.options?.approveCall;
  if (approve === undefined) {
    return;
  }
  bridge.serial += 1;
  const call: StartSessionCall = { launch, controller: new AbortController(), isSettled: false };
  bridge.calls.push(call);
  const message: JsonRecord = {
    jsonrpc: "2.0",
    id: bridge.serial,
    method: "tools/call",
    params: {
      name: "start_session",
      arguments: {
        cwd: `/workspace/place-${bridge.serial}`,
        initiation: "user_asked",
        prompt: "Tidy the notes.",
      },
    },
  };
  const settled = (): void => {
    call.isSettled = true;
  };
  const approval = approve(SERVER, message, { signal: call.controller.signal });
  void approval.then(settled, (error: unknown): void => {
    settled();
    bridge.failures.push(`the start-session approval threw: ${describeError(error)}`);
  });
}

/** Hangs up the calls still waiting: those of launch `launch` when it exits, or every one at the end. */
function hangUpStartSessions(bridge: QuietBridge, launch?: number): void {
  for (const call of bridge.calls) {
    if (!call.isSettled && (launch === undefined || call.launch === launch)) {
      call.controller.abort();
    }
  }
}

/** `agy` hangs up its oldest `start_session` call still waiting for Desktop, which aborts the call's approval. */
function hangUpOldestStartSession(bridge: QuietBridge): void {
  bridge.calls.find((call) => !call.isSettled)?.controller.abort();
}

export type { QuietBridge };
export {
  callStartSession,
  createQuietBridge,
  hangUpOldestStartSession,
  hangUpStartSessions,
  sdkServersOfInitialize,
};
