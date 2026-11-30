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
 * Post-start model and effort enforcement for `ccd_session.start_session` calls routed through `seatd-pipe`: Desktop
 * can launch the child on the parent's model or effort (a gateway model, or a higher effort, it does not rank), and
 * then either leave it there or change the model itself a moment after the brief started, which swaps the child's
 * program and stops the brief. Either way the brief has to run once, on what was asked for.
 *
 * Desktop answers `start_session` while the child is still starting, and the child's own init then names its model
 * and receives the brief. The enforcer follows every model the child shows from the first read, and decides once the
 * child has started and its model held still. A child that never showed a wrong model is left alone, and so is one
 * that showed it only while starting and runs, or answered, its brief on the requested model. Otherwise it sets what is
 * still wrong first, while the brief runs, so a refused switch leaves the brief running on the model it has rather
 * than stopped; then stops the turn, waits for the stop to take, clears it and sends the brief again. It repeats that
 * while Desktop refuses the resend as transient or the child's model reverts.
 */

const RESTART_ATTEMPT_LIMIT = 15;
const RESTART_RETRY_MS = 250;

interface MismatchPlan {
  readonly shouldSwitchModel: boolean;
  readonly shouldSwitchEffort: boolean;
}

interface SwitchRequest {
  readonly actual: SessionConfigSnapshot;
  readonly intent: StartSessionModelIntent;
  readonly plan: MismatchPlan;
  /** The child showed another model, and Desktop has since put it on the requested one itself, stopping the brief. */
  readonly isChangedByDesktop: boolean;
}

/** How one stop, switch, clear and resend went: done, refused for good, or worth another try. */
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

async function applyModelAndEffort(
  link: ChildSessionLink,
  request: SwitchRequest,
): Promise<string | undefined> {
  const { actual, intent, plan } = request;
  if (plan.shouldSwitchModel && intent.requestedModel !== undefined) {
    const model = pickerModelIdOf(intent.requestedModel);
    const switchReply = await callOnChild(link, "set_session_model", { model });
    if (isMcpReplyError(switchReply)) {
      const reason = mcpReplyTextOf(switchReply).trim() || "set_session_model failed";
      return ` (Warning: Desktop ignored model "${intent.requestedModel}" and started on "${actual.model ?? "unknown"}"; set_session_model failed, so the brief goes on running there: ${reason})`;
    }
  }
  if (plan.shouldSwitchEffort && intent.requestedEffort !== undefined) {
    const effortReply = await callOnChild(link, "set_session_effort", { effort: intent.requestedEffort });
    if (isMcpReplyError(effortReply)) {
      const reason = mcpReplyTextOf(effortReply).trim() || "set_session_effort failed";
      return ` (Warning: Desktop ignored effort "${intent.requestedEffort}"; set_session_effort failed: ${reason})`;
    }
  }
  return undefined;
}

/** Confirms with `get_session` that the restarted child runs on the requested model, when its model was changed. */
async function confirmedModelNote(
  link: ChildSessionLink,
  request: SwitchRequest,
): Promise<string | undefined> {
  const requested = request.intent.requestedModel;
  const isModelChanged = request.plan.shouldSwitchModel || request.isChangedByDesktop;
  if (!isModelChanged || requested === undefined) {
    return undefined;
  }
  const final = sessionConfigFromReply(await callOnChild(link, "get_session"));
  if (isSameModelId(final.model, requested)) {
    return undefined;
  }
  return ` (Warning: seatd-pipe switched the child to "${requested}" and restarted the prompt, but Desktop reports it on "${final.model ?? "unknown"}")`;
}

async function restartOnRequestedConfig(
  link: ChildSessionLink,
  request: SwitchRequest,
): Promise<RestartOutcome> {
  const failureNote = await applyModelAndEffort(link, request);
  if (failureNote !== undefined) {
    return { kind: "final", note: failureNote };
  }
  await callOnChild(link, "stop_session");
  await awaitTurnStopped(link);
  await callOnChild(link, "clear_session");
  const sendReply = await callOnChild(link, "send_message", { message: replayBriefOf(request.intent) });
  if (isMcpReplyError(sendReply)) {
    const reason = mcpReplyTextOf(sendReply).trim() || "send_message failed";
    const note = ` (seatd-pipe switched ${appliedSummaryOf(request)} and cleared the initial turn, but restarting the prompt failed: ${reason})`;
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

/** The request for the next try: a model that reverted is set again, even one Desktop had changed itself. */
function nextTryOf(request: SwitchRequest, outcome: RestartOutcome): SwitchRequest {
  if (outcome.kind !== "reverted" || request.intent.requestedModel === undefined) {
    return request;
  }
  return { ...request, plan: { ...request.plan, shouldSwitchModel: true } };
}

/** Restarts the child, and while the outcome is worth another try, waits a backoff and restarts it again. */
async function restartUntilSettled(
  link: ChildSessionLink,
  request: SwitchRequest,
  attemptsLeft: number,
): Promise<RestartOutcome> {
  const outcome = await restartOnRequestedConfig(link, request);
  const isWorthAnotherTry = outcome.kind === "retry" || outcome.kind === "reverted";
  if (!isWorthAnotherTry || attemptsLeft <= 1) {
    return outcome;
  }
  await link.sleep(RESTART_RETRY_MS);
  return restartUntilSettled(link, nextTryOf(request, outcome), attemptsLeft - 1);
}

async function applyRequestedConfig(
  link: ChildSessionLink,
  options: SwitchRequest & { readonly startReply: JsonRecord },
): Promise<JsonRecord> {
  const outcome = await restartUntilSettled(link, options, RESTART_ATTEMPT_LIMIT);
  if (outcome.kind !== "restarted") {
    return appendNoteToMcpReply(options.startReply, outcome.note);
  }
  return appendNoteToMcpReply(options.startReply, restartedNoteOf(options));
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

function planOf(intent: StartSessionModelIntent, actual: SessionConfigSnapshot): MismatchPlan {
  return {
    shouldSwitchModel:
      intent.requestedModel !== undefined && !isSameModelId(actual.model, intent.requestedModel),
    shouldSwitchEffort:
      intent.requestedEffort !== undefined && !isSameEffort(actual.effort, intent.requestedEffort),
  };
}

/** One model the child showed, and whether Desktop still reported it starting then. */
interface ShownModel {
  readonly model: string | undefined;
  readonly isStarting: boolean;
}

/** Whether a model the child showed, once started or while starting, was not the requested one. */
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

/**
 * Whether a child on what was asked for, whose other model showed only while it was starting, had its brief stopped:
 * a change Desktop made before the brief leaves it running or answered; one made just after ends it, as the swap took
 * over, with no reply in its transcript. A child still running, or one whose transcript cannot be read, is left alone.
 */
async function isBriefStopped(
  link: ChildSessionLink,
  settled: JsonRecord | undefined,
  options: { readonly plan: MismatchPlan; readonly other: ReturnType<typeof otherModelShown> },
): Promise<boolean> {
  const { plan, other } = options;
  if (other.isOnceStarted || plan.shouldSwitchModel || plan.shouldSwitchEffort) {
    return true;
  }
  if (sessionStatusFromReply(settled).isRunning) {
    return false;
  }
  const events = await callOnChild(link, "list_events");
  return !(isMcpReplyError(events) || hasAssistantReply(mcpReplyTextOf(events)));
}

/** Reads the child until it has started and its model held still, then switches and restarts what is still wrong. */
async function enforceOnChild(
  link: ChildSessionLink,
  intent: StartSessionModelIntent,
  startReply: JsonRecord,
): Promise<JsonRecord> {
  const shown: ShownModel[] = [];
  const seen: ReadSeen = (reply: JsonRecord | undefined): void => {
    if (!isMcpReplyError(reply)) {
      const { model } = sessionConfigFromReply(reply);
      shown.push({ model, isStarting: sessionStatusFromReply(reply).isStarting });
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
  const isChangedByDesktop = isModelOff && !plan.shouldSwitchModel;
  return await applyRequestedConfig(link, { actual, intent, plan, isChangedByDesktop, startReply });
}

/** Enforces `intent` on a child Desktop started, noting what was done on `reply`; a failure leaves `reply` as it was. */
async function enforceOnStartedChild(options: {
  readonly forward: SdkMessageForwarder;
  sleep?(milliseconds: number): Promise<void>;
  readonly log?: ((line: string) => void) | undefined;
  readonly childSessionId: string;
  readonly intent: StartSessionModelIntent;
  readonly reply: JsonRecord;
}): Promise<JsonRecord> {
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

/** Enforces the requested `model` and `effort` after a `ccd_session.start_session` call when Desktop ignored them. */
function enforceStartSessionModel(options: {
  readonly serverName: string;
  readonly message: JsonRecord;
  readonly reply: JsonRecord;
  readonly forward: SdkMessageForwarder;
  sleep?(milliseconds: number): Promise<void>;
  readonly log?: ((line: string) => void) | undefined;
}): Promise<JsonRecord> {
  const intent = startSessionModelIntentOf(options.serverName, options.message);
  const childSessionId = startedSessionIdOf(options.reply);
  if (intent === undefined || childSessionId === undefined) {
    return Promise.resolve(options.reply);
  }
  return enforceOnStartedChild({ ...options, childSessionId, intent });
}

export { enforceOnStartedChild, enforceStartSessionModel };
