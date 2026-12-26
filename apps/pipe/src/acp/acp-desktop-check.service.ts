import type { JsonRecord } from "./acp.types.ts";
import {
  callbacksFor,
  combinedVerdict,
  type HookVerdict,
  hookCallbackRequest,
  verdictOfAnswer,
} from "./acp-desktop-hooks.policy.ts";
import { desktopToolInput } from "./acp-hook-payload.policy.ts";
import { stringField } from "./acp-json.policy.ts";
import { canUseToolMcpMetadataOf } from "./acp-mcp-cards.policy.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";

/*
 * Desktop's own check of a call to a tool it serves: its PreToolUse hooks (`acp-desktop-hooks.policy.ts`), run as Claude
 * Code runs them, before the call and under the tool-use id the call is then forwarded with. Desktop answers what to do
 * with the call, and notes there what its server asks for when the call arrives.
 */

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

function askHook(state: AcpSessionState, callbackId: string, call: DesktopCall): Promise<JsonRecord> {
  const requestId = state.deps.uuid();
  const answered = Promise.withResolvers<JsonRecord>();
  state.pendingHookCalls.set(requestId, answered.resolve);
  const sessionId = state.live?.sessionId ?? state.earlySessionId;
  const base = {
    sessionId,
    cwd: state.deps.cwd,
    permissionMode: state.permissionMode,
    transcriptPath: state.deps.hooks?.transcriptPathOf?.(sessionId),
  };
  const input = desktopToolInput(base, { ...call, subagent: call.subagent });
  state.deps.writeLine(hookCallbackRequest(requestId, { callbackId, toolUseId: call.toolUseId, input }));
  return answered.promise;
}

/** Runs every hook Desktop registered for the call, and answers what they decided together. */
async function checkWithDesktop(state: AcpSessionState, call: DesktopCall): Promise<HookVerdict> {
  const verdicts = await Promise.all(
    callbacksFor(state.desktopHooks, call.name).map(async ({ id, isBlockedOnFailure }) => {
      const response = await askHook(state, id, call);
      if (response.subtype !== "success") {
        const why = stringField(response, "error") ?? "no reason given";
        state.deps.log(`seatd-pipe: Desktop's check of ${call.name} failed: ${why}`);
      }
      return verdictOfAnswer(response, isBlockedOnFailure);
    }),
  );
  return combinedVerdict(verdicts);
}

/** Desktop's answer to the hook call `requestId`. False when no such call waits. */
function settleHookCall(state: AcpSessionState, requestId: string, response: JsonRecord): boolean {
  const resolve = state.pendingHookCalls.get(requestId);
  state.pendingHookCalls.delete(requestId);
  resolve?.(response);
  return resolve !== undefined;
}

/** Ends every check still waiting on Desktop: the `agy` that made the calls, or the session, is over. */
function endHookCalls(state: AcpSessionState): void {
  for (const requestId of [...state.pendingHookCalls.keys()]) {
    settleHookCall(state, requestId, { subtype: "error", error: "the session no longer waits for it" });
  }
}

export { checkWithDesktop, desktopServerOf, endHookCalls, settleHookCall };
