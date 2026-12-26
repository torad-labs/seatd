import type { JsonRecord } from "./acp.types.ts";
import { controlCancelRequest } from "./acp-control-frames.policy.ts";
import {
  callbacksFor,
  combinedVerdict,
  ENDED,
  type HookCallback,
  type HookVerdict,
  hookCallbackRequest,
  verdictOfAnswer,
} from "./acp-desktop-hooks.policy.ts";
import { desktopToolInput } from "./acp-hook-payload.policy.ts";
import { stringField } from "./acp-json.policy.ts";
import { canUseToolMcpMetadataOf } from "./acp-mcp-cards.policy.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { timerOf } from "./acp-timer.service.ts";

/*
 * Desktop's own check of a call to a tool it serves: its PreToolUse hooks (`acp-desktop-hooks.policy.ts`), run as Claude
 * Code runs them, before the call and under the tool-use id the call is then forwarded with. Desktop answers what to do
 * with the call, and notes there what its server asks for when the call arrives. A check that ends before Desktop
 * answered lets no call run, and Desktop is told to drop it.
 */

const MS_PER_SECOND = 1000;

interface DesktopCall {
  readonly toolUseId: string;
  /** The tool as its card names it (`mcp__<server>__<tool>`). */
  readonly name: string;
  readonly input: JsonRecord;
  /** The server as Desktop named it. */
  readonly serverName: string;
  readonly subagent?: string | undefined;
}

/** The name Desktop gave the server a call goes to, when Desktop itself serves it; none for any other server. */
function desktopServerOf(state: AcpSessionState, serverName: string | undefined): string | undefined {
  const { mcpServer } = canUseToolMcpMetadataOf(serverName, state);
  if (mcpServer?.source !== "sdk") {
    return undefined;
  }
  return mcpServer.name;
}

/** Gives up on the hook call `requestId`: the check goes on with `response`, and Desktop is told nobody waits for its own. */
function dropHookCall(state: AcpSessionState, requestId: string, response: JsonRecord): void {
  if (settleHookCall(state, requestId, response) && !state.isClosed) {
    state.deps.writeLine(controlCancelRequest(requestId));
  }
}

function askHook(state: AcpSessionState, callback: HookCallback, call: DesktopCall): Promise<JsonRecord> {
  const requestId = state.deps.uuid();
  const answered = Promise.withResolvers<JsonRecord>();
  let stopTimer: (() => void) | undefined;
  const { timeout } = callback;
  if (timeout !== undefined) {
    stopTimer = timerOf(state.deps).after(timeout * MS_PER_SECOND, (): void =>
      dropHookCall(state, requestId, {
        subtype: "error",
        error: `Desktop did not answer within ${timeout} s`,
      }),
    );
  }
  state.pendingHookCalls.set(requestId, {
    toolUseId: call.toolUseId,
    settle: (response: JsonRecord): void => {
      stopTimer?.();
      answered.resolve(response);
    },
  });
  const sessionId = state.live?.sessionId ?? state.earlySessionId;
  const base = {
    sessionId,
    cwd: state.deps.cwd,
    permissionMode: state.permissionMode,
    transcriptPath: state.deps.hooks?.transcriptPathOf?.(sessionId),
  };
  const input = desktopToolInput(base, { ...call, subagent: call.subagent });
  state.deps.writeLine(
    hookCallbackRequest(requestId, { callbackId: callback.id, toolUseId: call.toolUseId, input }),
  );
  return answered.promise;
}

/** Runs every hook Desktop registered for the call, and answers what they decided together. */
async function checkWithDesktop(state: AcpSessionState, call: DesktopCall): Promise<HookVerdict> {
  const verdicts = await Promise.all(
    callbacksFor(state.desktopHooks, call.name).map(async (callback) => {
      const response = await askHook(state, callback, call);
      if (response.subtype === "error") {
        const why = stringField(response, "error") ?? "no reason given";
        state.deps.log(`seatd-pipe: Desktop's check of ${call.name} failed: ${why}`);
      }
      return verdictOfAnswer(response, callback.isBlockedOnFailure);
    }),
  );
  return combinedVerdict(verdicts);
}

/** Desktop's answer to the hook call `requestId`. False when no such call waits. */
function settleHookCall(state: AcpSessionState, requestId: string, response: JsonRecord): boolean {
  const pending = state.pendingHookCalls.get(requestId);
  state.pendingHookCalls.delete(requestId);
  pending?.settle(response);
  return pending !== undefined;
}

/**
 * Ends the checks still waiting on Desktop, which lets none of their calls run: the one of the call `toolUseId`, or
 * every one, once the turn was stopped or the `agy` that made the calls, or the session, is over.
 */
function endHookCalls(state: AcpSessionState, toolUseId?: string): void {
  for (const [requestId, pending] of [...state.pendingHookCalls]) {
    if (toolUseId === undefined || pending.toolUseId === toolUseId) {
      dropHookCall(state, requestId, { subtype: ENDED });
    }
  }
}

export { checkWithDesktop, desktopServerOf, endHookCalls, settleHookCall };
