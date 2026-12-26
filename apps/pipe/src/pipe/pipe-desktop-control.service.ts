import type { PipeControlOutcome } from "@seatd/protocol/pipe-control-wire";
import type { DesktopRecord, DesktopStartSession } from "./pipe-desktop.port.ts";
import type { Relay } from "./pipe-relay.types.ts";
import { answerOfReply } from "./pipe-start-call.policy.ts";
import type { JsonObject } from "./pipe-start-model.policy.ts";
import { type PipeTimer, within } from "./pipe-timer.service.ts";

/*
 * The one call `seatd-pipe` makes to Claude Desktop for a control command: `ccd_session_mgmt.set_session_model` for a
 * model switch and `set_session_effort` for a thinking-effort change, over this seat's upstream MCP channel, so
 * Desktop keeps the change as its own. Desktop answers on stdin, which only reaches the program once Desktop's first
 * line has gone through, so the call waits for that line within half its budget and keeps the other half for the
 * answer. An unanswered call is `uncertain`: it reached Desktop, which may still make the change.
 */

interface DesktopMcpChannel {
  readonly bridge: Pick<DesktopStartSession, "isJsonRecord" | "recordField" | "stringField" | "wireObject">;
  forwardMcp(
    serverName: string,
    message: DesktopRecord,
    options?: { readonly timeoutMs?: number },
  ): Promise<JsonObject | undefined>;
}

interface DesktopCallState {
  readonly options: {
    readonly relay?: Pick<Relay, "hasFirstLine" | "waitForFirstLine"> | undefined;
    readonly desktopMcp?: DesktopMcpChannel | undefined;
    readonly openTurn?: { hasQueuedMessages(): boolean } | undefined;
    /** What a model change held in the launcher waits for, in words; undefined while none is held. */
    heldChange?(): string | undefined;
  };
  uuid(): string;
  readonly desktopTimeoutMs: number;
  readonly timer: PipeTimer;
  readonly activeTimers: Set<() => void>;
  readonly stopWaiters: Set<() => void>;
  readonly isStopped: boolean;
}

/** One Desktop call: the tool to call, what it changes in a refusal's words, and the arguments beside the session. */
interface DesktopCall {
  readonly id: string;
  readonly tool: "set_session_model" | "set_session_effort";
  readonly subject: "model" | "effort";
  /** What Desktop does with it, for the words a refusal or an unanswered call uses. */
  readonly does: "switch the model" | "set the effort";
  /** How a call that never went says the seat is unchanged. */
  readonly unchanged: "the model was not switched" | "the effort was not set";
  /** How a reply that cannot be matched says the change may yet happen. */
  readonly may: "the switch may still take effect" | "the change may still take effect";
  readonly hostSession: string;
  /** Beside the session: a model name or an effort level, which are the only arguments these tools take. */
  readonly arguments: Readonly<Record<string, string>>;
}

type FirstLineWait =
  | { readonly ready: true }
  | { readonly ready: false; readonly outcome: PipeControlOutcome };

/** The channel is gone: said of a command's own id, so a caller that never reached Desktop is told that first. */
function desktopUnavailable(id: string): PipeControlOutcome {
  return { id, ok: false, reason: "Desktop MCP channel is unavailable", errorKind: "transport" };
}

function unavailable(call: DesktopCall): PipeControlOutcome {
  return desktopUnavailable(call.id);
}

async function waitForFirstLine(
  state: DesktopCallState,
  relay: Pick<Relay, "hasFirstLine" | "waitForFirstLine">,
  call: DesktopCall,
  budgetMs: number,
): Promise<FirstLineWait> {
  if (relay.hasFirstLine()) {
    return { ready: true };
  }
  const abort = new AbortController();
  const stopped = Promise.withResolvers<"stopped">();
  const wake = (): void => stopped.resolve("stopped");
  state.stopWaiters.add(wake);
  let bounded: Awaited<ReturnType<typeof within<boolean | "stopped">>>;
  try {
    bounded = await within(
      state.timer,
      Promise.race([relay.waitForFirstLine({ signal: abort.signal }), stopped.promise]),
      { milliseconds: budgetMs, cancels: state.activeTimers },
    );
  } finally {
    abort.abort();
    state.stopWaiters.delete(wake);
  }
  if (state.isStopped || (bounded.kind === "value" && bounded.value === "stopped")) {
    return { ready: false, outcome: unavailable(call) };
  }
  if (bounded.kind === "timeout") {
    return {
      ready: false,
      outcome: {
        id: call.id,
        ok: false,
        reason: `Desktop did not send its first line within ${budgetMs} ms; ${call.unchanged}`,
        errorKind: "transport",
      },
    };
  }
  if (bounded.value === false) {
    return {
      ready: false,
      outcome: {
        id: call.id,
        ok: false,
        reason: `Desktop closed input before sending its first line; ${call.unchanged}`,
        errorKind: "transport",
      },
    };
  }
  return { ready: true };
}

function callOutcome(call: DesktopCall, rpcId: string, reply: JsonObject): PipeControlOutcome {
  const answer = answerOfReply(reply);
  if (
    (reply.id !== undefined && reply.id !== rpcId) ||
    (!answer.isError && (reply.id !== rpcId || answer.text.length === 0))
  ) {
    return {
      id: call.id,
      ok: false,
      reason: `Desktop returned an unmatched or incomplete ${call.subject} reply; ${call.may}`,
      errorKind: "uncertain",
    };
  }
  if (answer.isError) {
    // A tool error says why in its text; a JSON-RPC error says why in `error.message`.
    const said = answer.text.trim();
    return {
      id: call.id,
      ok: false,
      reason: [said, `Desktop refused ${call.tool}`].find((text) => text.length > 0) ?? said,
      errorKind: "refused",
    };
  }
  const note = answer.text.trim();
  return { id: call.id, ok: true, via: "desktop", ...(note.length > 0 && { note }) };
}

async function runDesktopCall(state: DesktopCallState, call: DesktopCall): Promise<PipeControlOutcome> {
  const channel = state.options.desktopMcp;
  if (state.isStopped || channel === undefined) {
    return unavailable(call);
  }
  const startedAt = state.timer.now();
  const { relay } = state.options;
  if (relay !== undefined && !relay.hasFirstLine()) {
    // Reserve half the budget for the call so a late first line never triggers a 1 ms uncertain call.
    const first = await waitForFirstLine(state, relay, call, Math.floor(state.desktopTimeoutMs / 2));
    if (!first.ready) {
      return first.outcome;
    }
  }
  if (state.isStopped) {
    return unavailable(call);
  }
  const remainingMs = Math.max(1, state.desktopTimeoutMs - Math.max(0, state.timer.now() - startedAt));
  const rpcId = `seatd-set-${call.subject}-${state.uuid()}`;
  const reply = await channel.forwardMcp(
    "ccd_session_mgmt",
    {
      jsonrpc: "2.0",
      id: rpcId,
      method: "tools/call",
      params: {
        name: call.tool,
        arguments: {
          ...channel.bridge.wireObject([["session_id", call.hostSession]]),
          ...call.arguments,
        },
      },
    },
    { timeoutMs: remainingMs },
  );
  const waitsFor = state.options.heldChange?.();
  if (reply === undefined && call.subject === "model" && waitsFor !== undefined) {
    return {
      id: call.id,
      ok: false,
      reason: `Desktop has not made the switch yet: ${waitsFor}; ${call.may}`,
      errorKind: "uncertain",
    };
  }
  if (reply === undefined && state.options.openTurn?.hasQueuedMessages() === true) {
    return {
      id: call.id,
      ok: false,
      reason: `this session still has messages waiting to run; once they have, Desktop may still ${call.does}`,
      errorKind: "uncertain",
    };
  }
  if (reply === undefined) {
    // The call went to Desktop; only its answer is missing, so Desktop may still make the change.
    return {
      id: call.id,
      ok: false,
      reason: `Desktop did not answer ccd_session_mgmt.${call.tool} within ${remainingMs} ms; it may still ${call.does}`,
      errorKind: "uncertain",
    };
  }
  return callOutcome(call, rpcId, reply);
}

export type { DesktopCall, DesktopCallState, DesktopMcpChannel };
export { desktopUnavailable, runDesktopCall };
