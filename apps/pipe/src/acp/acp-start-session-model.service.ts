import type { JsonRecord, SdkMessageForwarder } from "./acp.types.ts";
import { describeError } from "./acp-error.policy.ts";
import {
  awaitTurnStopped,
  type ChildSessionLink,
  callOnChild,
  type ReadSeen,
  readSettledChild,
  readStartedChild,
} from "./acp-session-mgmt.service.ts";
import {
  appendNoteToMcpReply,
  hasAssistantReply,
  isMcpReplyError,
  isSameEffort,
  isSameModelId,
  isTransientSendRefusal,
  mcpReplyTextOf,
  pickerModelIdOf,
  replayBriefOf,
  type SessionConfigSnapshot,
  type StartSessionModelIntent,
  sessionConfigFromReply,
  sessionStatusFromReply,
  startedSessionIdOf,
  startSessionModelIntentOf,
} from "./acp-start-session-model.policy.ts";

/*
 * Post-start model and effort enforcement for `ccd_session.start_session` calls routed through `seatd-pipe`: waits
 * until the child has started and its model held still, applies requested model/effort if mismatched, verifies
 * stop_session, turn stop, and clear_session before resending the brief, and retries transient resends or reverts.
 */

const RESTART_ATTEMPT_LIMIT = 15;
const RESTART_RETRY_MS = 250;

interface SwitchRequest {
  readonly actual: SessionConfigSnapshot;
  readonly intent: StartSessionModelIntent;
  readonly plan: { readonly shouldSwitchModel: boolean; readonly shouldSwitchEffort: boolean };
  readonly isChangedByDesktop: boolean;
}

type RestartOutcome =
  | { readonly kind: "restarted" }
  | { readonly kind: "final"; readonly note: string }
  | { readonly kind: "retry"; readonly note: string }
  | { readonly kind: "reverted"; readonly note: string };

function appliedSummaryOf(request: SwitchRequest): string {
  const { actual, intent, plan } = request;
  const parts: string[] = [];
  if (plan.shouldSwitchModel && intent.requestedModel !== undefined) {
    parts.push(`model from "${actual.model ?? "inherited"}" to "${intent.requestedModel}"`);
  }
  if (plan.shouldSwitchEffort && intent.requestedEffort !== undefined) {
    parts.push(`effort from "${actual.effort ?? "inherited"}" to "${intent.requestedEffort}"`);
  }
  return parts.join(" and ");
}

function errorReasonOf(reply: JsonRecord | undefined, fallback: string): string {
  return mcpReplyTextOf(reply).trim() || fallback;
}

async function applyModelAndEffort(
  link: ChildSessionLink,
  request: SwitchRequest,
): Promise<string | undefined> {
  const { actual, intent, plan } = request;
  if (plan.shouldSwitchModel && intent.requestedModel !== undefined) {
    const reply = await callOnChild(link, "set_session_model", {
      model: pickerModelIdOf(intent.requestedModel),
    });
    if (isMcpReplyError(reply)) {
      return ` (Warning: Desktop ignored model "${intent.requestedModel}" and started on "${actual.model ?? "unknown"}"; set_session_model failed, so the brief goes on running there: ${errorReasonOf(reply, "set_session_model failed")})`;
    }
  }
  if (plan.shouldSwitchEffort && intent.requestedEffort !== undefined) {
    const reply = await callOnChild(link, "set_session_effort", { effort: intent.requestedEffort });
    if (isMcpReplyError(reply)) {
      return ` (Warning: Desktop ignored effort "${intent.requestedEffort}"; set_session_effort failed: ${errorReasonOf(reply, "set_session_effort failed")})`;
    }
  }
  return undefined;
}

async function confirmedModelNote(
  link: ChildSessionLink,
  request: SwitchRequest,
): Promise<string | undefined> {
  const requested = request.intent.requestedModel;
  if (!(request.plan.shouldSwitchModel || request.isChangedByDesktop) || requested === undefined) {
    return undefined;
  }
  const final = sessionConfigFromReply(await callOnChild(link, "get_session"));
  if (isSameModelId(final.model, requested)) {
    return undefined;
  }
  return ` (Warning: seatd-pipe switched the child to "${requested}" and restarted the prompt, but Desktop reports it on "${final.model ?? "unknown"}")`;
}

async function stopAndClearInitialTurn(
  link: ChildSessionLink,
  request: SwitchRequest,
): Promise<string | undefined> {
  const summary = appliedSummaryOf(request);
  let prefix = "";
  if (summary.length > 0) {
    prefix = `switched ${summary}, `;
  }
  const stopReply = await callOnChild(link, "stop_session");
  if (isMcpReplyError(stopReply)) {
    return ` (Warning: seatd-pipe ${prefix}but stop_session failed, so the brief was not resent: ${errorReasonOf(stopReply, "stop_session failed")})`;
  }
  if (!(await awaitTurnStopped(link))) {
    return ` (Warning: seatd-pipe ${prefix}but the initial turn did not stop in time, so the brief was not resent)`;
  }
  const clearReply = await callOnChild(link, "clear_session");
  if (isMcpReplyError(clearReply)) {
    return ` (Warning: seatd-pipe ${prefix}but clear_session failed, so the brief was not resent: ${errorReasonOf(clearReply, "clear_session failed")})`;
  }
  return undefined;
}

async function restartOnRequestedConfig(
  link: ChildSessionLink,
  request: SwitchRequest,
): Promise<RestartOutcome> {
  const failureNote =
    (await applyModelAndEffort(link, request)) ?? (await stopAndClearInitialTurn(link, request));
  if (failureNote !== undefined) {
    return { kind: "final", note: failureNote };
  }
  const sendReply = await callOnChild(link, "send_message", { message: replayBriefOf(request.intent) });
  if (isMcpReplyError(sendReply)) {
    const note = ` (seatd-pipe switched ${appliedSummaryOf(request)} and cleared the initial turn, but restarting the prompt failed: ${errorReasonOf(sendReply, "send_message failed")})`;
    if (isTransientSendRefusal(sendReply)) {
      return { kind: "retry", note };
    }
    return { kind: "final", note };
  }
  const revertedNote = await confirmedModelNote(link, request);
  if (revertedNote !== undefined) {
    return { kind: "reverted", note: revertedNote };
  }
  return { kind: "restarted" };
}

async function restartUntilSettled(
  link: ChildSessionLink,
  request: SwitchRequest,
  attemptsLeft: number,
): Promise<RestartOutcome> {
  const outcome = await restartOnRequestedConfig(link, request);
  if ((outcome.kind !== "retry" && outcome.kind !== "reverted") || attemptsLeft <= 1) {
    return outcome;
  }
  await link.sleep(RESTART_RETRY_MS);
  let next = request;
  if (outcome.kind === "reverted" && request.intent.requestedModel !== undefined) {
    next = { ...request, plan: { ...request.plan, shouldSwitchModel: true } };
  }
  return restartUntilSettled(link, next, attemptsLeft - 1);
}

function restartedNoteOf(request: SwitchRequest): string {
  const summary = appliedSummaryOf(request);
  if (!request.isChangedByDesktop) {
    return ` [seatd-pipe switched ${summary} and restarted the turn because Desktop ignored the start_session parameter.]`;
  }
  const requested = request.intent.requestedModel ?? "";
  let switched = "";
  if (summary.length > 0) {
    switched = ` switched ${summary},`;
  }
  return ` [Desktop changed the model to "${requested}" after the brief had started, which stopped it; seatd-pipe${switched} cleared the stopped turn and sent the brief again.]`;
}

function planOf(intent: StartSessionModelIntent, actual: SessionConfigSnapshot): SwitchRequest["plan"] {
  const shouldSwitchModel =
    intent.requestedModel !== undefined && !isSameModelId(actual.model, intent.requestedModel);
  const shouldSwitchEffort =
    intent.requestedEffort !== undefined && !isSameEffort(actual.effort, intent.requestedEffort);
  return { shouldSwitchModel, shouldSwitchEffort };
}

interface ShownModel {
  readonly model: string | undefined;
  readonly isStarting: boolean;
}

function otherModelShown(
  shown: readonly ShownModel[],
  requested: string | undefined,
): { readonly isOnceStarted: boolean; readonly isWhileStarting: boolean } {
  const isOther = (entry: ShownModel): boolean =>
    requested !== undefined && entry.model !== undefined && !isSameModelId(entry.model, requested);
  return {
    isOnceStarted: shown.some((entry) => !entry.isStarting && isOther(entry)),
    isWhileStarting: shown.some((entry) => entry.isStarting && isOther(entry)),
  };
}

async function isBriefStopped(
  link: ChildSessionLink,
  settled: JsonRecord | undefined,
  options: { readonly plan: SwitchRequest["plan"]; readonly other: ReturnType<typeof otherModelShown> },
): Promise<boolean> {
  if (options.other.isOnceStarted || options.plan.shouldSwitchModel || options.plan.shouldSwitchEffort) {
    return true;
  }
  if (sessionStatusFromReply(settled).isRunning) {
    return false;
  }
  const events = await callOnChild(link, "list_events");
  return !(isMcpReplyError(events) || hasAssistantReply(mcpReplyTextOf(events)));
}

async function enforceOnChild(
  link: ChildSessionLink,
  intent: StartSessionModelIntent,
  startReply: JsonRecord,
): Promise<JsonRecord> {
  const shown: ShownModel[] = [];
  const seen: ReadSeen = (reply: JsonRecord | undefined): void => {
    if (!isMcpReplyError(reply)) {
      shown.push({
        model: sessionConfigFromReply(reply).model,
        isStarting: sessionStatusFromReply(reply).isStarting,
      });
    }
  };
  const started = await readStartedChild(link, seen);
  if (isMcpReplyError(started)) {
    return startReply;
  }
  const early = otherModelShown(shown, intent.requestedModel);
  const isModelOff = early.isOnceStarted || early.isWhileStarting;
  if (!(isModelOff || planOf(intent, sessionConfigFromReply(started)).shouldSwitchEffort)) {
    return startReply;
  }
  const settled = await readSettledChild(link, started, seen);
  if (isMcpReplyError(settled)) {
    return startReply;
  }
  const actual = sessionConfigFromReply(settled);
  const plan = planOf(intent, actual);
  const other = otherModelShown(shown, intent.requestedModel);
  if (!(await isBriefStopped(link, settled, { plan, other }))) {
    return startReply;
  }
  const request: SwitchRequest = {
    actual,
    intent,
    plan,
    isChangedByDesktop: isModelOff && !plan.shouldSwitchModel,
  };
  const outcome = await restartUntilSettled(link, request, RESTART_ATTEMPT_LIMIT);
  if (outcome.kind !== "restarted") {
    return appendNoteToMcpReply(startReply, outcome.note);
  }
  return appendNoteToMcpReply(startReply, restartedNoteOf(request));
}

interface EnforceSharedOptions {
  readonly forward: SdkMessageForwarder;
  sleep?(milliseconds: number): Promise<void>;
  readonly log?: ((line: string) => void) | undefined;
  readonly reply: JsonRecord;
}

async function enforceOnStartedChild(
  options: EnforceSharedOptions & {
    readonly childSessionId: string;
    readonly intent: StartSessionModelIntent;
  },
): Promise<JsonRecord> {
  const link: ChildSessionLink = {
    forward: options.forward,
    sleep: options.sleep ?? ((milliseconds: number): Promise<void> => Bun.sleep(milliseconds)),
    childSessionId: options.childSessionId,
  };
  try {
    return await enforceOnChild(link, options.intent, options.reply);
  } catch (error: unknown) {
    options.log?.(`seatd-pipe: start_session model enforcement failed: ${describeError(error)}`);
    return options.reply;
  }
}

function enforceStartSessionModel(
  options: EnforceSharedOptions & { readonly serverName: string; readonly message: JsonRecord },
): Promise<JsonRecord> {
  const intent = startSessionModelIntentOf(options.serverName, options.message);
  const childSessionId = startedSessionIdOf(options.reply);
  if (intent === undefined || childSessionId === undefined) {
    return Promise.resolve(options.reply);
  }
  return enforceOnStartedChild({ ...options, childSessionId, intent });
}

export { enforceOnStartedChild, enforceStartSessionModel };
