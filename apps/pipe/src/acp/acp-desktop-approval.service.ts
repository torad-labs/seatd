import type { CallApproval, JsonRecord } from "./acp.types.ts";
import { checkWithDesktop, desktopServerOf, endHookCalls } from "./acp-desktop-check.service.ts";
import { desktopCallKey } from "./acp-desktop-grants.service.ts";
import type { HookVerdict } from "./acp-desktop-hooks.policy.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import { START_SESSION } from "./acp-launch-rules.policy.ts";
import { agyCatalogNameOf } from "./acp-mcp-status.policy.ts";
import { askOwnCard, LAUNCH_PROHIBITED, SESSION_GONE } from "./acp-own-card.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { isTurnStopped, UNANSWERED } from "./acp-waiting-asks.service.ts";

/** What a refusal by Desktop's hook is told as when Desktop gave no reason. */
const DESKTOP_REFUSED = "Desktop does not allow this call, so it was not run.";

type Refusal = typeof LAUNCH_PROHIBITED | typeof SESSION_GONE | typeof UNANSWERED;

/** Why a call must not run whatever Desktop's hooks say of it: a rule forbids it, or nobody waits for it any more. */
function refusalOf(
  state: AcpSessionState,
  call: Pick<AcpSessionState, "live"> & { readonly signal: AbortSignal; isForbidden(): boolean },
): Refusal | undefined {
  if (call.isForbidden()) {
    return LAUNCH_PROHIBITED;
  }
  if (state.isClosed || call.signal.aborted || state.live !== call.live) {
    return SESSION_GONE;
  }
  if (isTurnStopped(state)) {
    return UNANSWERED;
  }
  return undefined;
}

/** What was decided of a call before it came: the leave it was given, or that a Stop took that leave back. */
function decidedBefore(state: AcpSessionState, callKey: string): CallApproval | undefined {
  if (state.desktopGrants.takeStopped(callKey)) {
    return UNANSWERED;
  }
  const grant = state.desktopGrants.take(callKey);
  if (grant === undefined) {
    return undefined;
  }
  return { approved: true, toolUseId: grant.toolUseId, input: grant.input };
}

/** Desktop's check of the call, which ends once the caller hangs up: nobody waits for what it would say. */
async function checkForCaller(
  state: AcpSessionState,
  call: Parameters<typeof checkWithDesktop>[1],
  signal: AbortSignal,
): Promise<HookVerdict> {
  const hangUp = (): void => endHookCalls(state, call.toolUseId);
  signal.addEventListener("abort", hangUp, { once: true });
  return await checkWithDesktop(state, call).finally((): void => {
    signal.removeEventListener("abort", hangUp);
  });
}

/**
 * The leave a call to a tool Desktop serves goes out with. A call `agy` was given leave for carries that leave. One
 * with none waiting (its leave dropped by a change of model, mode or rules) is checked with Desktop here, and asked of
 * the person on a card of its own when Desktop says to. What forbids the call is read again once Desktop answered.
 */
async function approveDesktopCall(
  state: AcpSessionState,
  request: { readonly serverName: string; readonly message: JsonRecord; readonly signal: AbortSignal },
): Promise<CallApproval> {
  const { message, signal } = request;
  const params = recordField(message, "params");
  const tool = stringField(params, "name");
  const serverName = desktopServerOf(state, request.serverName);
  if (serverName === undefined || tool === undefined) {
    return true;
  }
  const name = `mcp__${agyCatalogNameOf(serverName)}__${tool}`;
  const input = recordField(params, "arguments") ?? {};
  const decided = decidedBefore(state, desktopCallKey(name, input));
  if (decided !== undefined) {
    return decided;
  }
  const isForbidden = (): boolean => name === START_SESSION && state.launchRules?.isDenied === true;
  const { live } = state;
  const refusal = (): Refusal | undefined => refusalOf(state, { live, signal, isForbidden });
  const refused = refusal();
  if (refused !== undefined) {
    return refused;
  }
  const toolUseId = `call_${state.deps.uuid()}`;
  const verdict = await checkForCaller(state, { toolUseId, name, input, serverName }, signal);
  if (verdict.decision === "deny") {
    return verdict.reason ?? DESKTOP_REFUSED;
  }
  const refusedSince = refusal();
  if (refusedSince !== undefined) {
    return refusedSince;
  }
  const isRuleAsk = name === START_SESSION && state.launchRules?.shouldAsk === true;
  if (verdict.decision !== "ask" && !isRuleAsk) {
    return { approved: true, toolUseId, input: verdict.input };
  }
  if (state.permissionMode === "dontAsk") {
    return "This call requires Desktop approval, but dontAsk prevents a request.";
  }
  return await askOwnCard(state, {
    card: {
      name,
      title: `Desktop tool ${serverName}/${tool}`,
      input: verdict.input ?? input,
      trackedTask: undefined,
      mcpServerName: serverName,
    },
    toolUseId,
    reason: verdict.reason,
    signal,
    isRuleAsk,
    isForbidden,
  });
}

export { approveDesktopCall, DESKTOP_REFUSED };
