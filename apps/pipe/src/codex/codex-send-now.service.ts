import { controlError, controlOk } from "../acp/acp-control-frames.policy.ts";
import { unsupportedReplyOf } from "../acp/acp-desktop-commands.policy.ts";
import { namingEvery, readerOf } from "../acp/acp-every-name.policy.ts";
import { stringField } from "../acp/acp-json.policy.ts";
import type { CodexAsked, CodexState } from "./codex.types.ts";
import { codexRequestNameOf } from "./codex-request-decisions.policy.ts";
import {
  type SendNowDecision,
  type SendNowPhase,
  type SendNowPosition,
  sendNowDecisionOf,
} from "./codex-send-now.policy.ts";
import { sendOwedStop } from "./codex-session-controls.service.ts";

/*
 * Desktop's Send now on a message it already handed to a Codex session (`update_queued_message` with `message_uuid`
 * and `priority: "now"`), and a message Desktop sends at priority "now", both done as `codex-send-now.policy.ts`
 * decides from the session's phase and the message's place. A request for any other change is refused as one this
 * session does not serve, saying what it serves.
 */

const APPLIED = "applied";
const TOO_LATE = "too_late";
/** What Send now carries besides the request's name. */
const SEND_NOW_FIELDS: ReadonlySet<string> = new Set(["message_uuid", "priority"]);

/** The phase a Codex session is in, for Send now, Stop and a withdrawal (`codex-send-now.policy.ts`). */
function codexPhaseOf(state: CodexState): SendNowPhase {
  const { inFlight } = state;
  if (inFlight?.stage === "turn") {
    return "user-turn-running";
  }
  // A message stopped while it was prepared has had its answer: what is left (its handoff) is the session's own.
  if (inFlight?.stage === "after-turn" || inFlight?.stage === "stopped") {
    return "after-turn";
  }
  if (inFlight !== undefined && state.isTurnRunning) {
    return "handoff-running";
  }
  if (inFlight !== undefined && state.live === undefined) {
    return "codex-starting";
  }
  if (inFlight !== undefined) {
    return "before-turn";
  }
  if (!state.hasAnsweredInitialize) {
    return "not-initialized";
  }
  if (state.queued.length > 0) {
    return "idle-with-queue";
  }
  return "idle-empty";
}

function positionOf(state: CodexState, uuid: string): SendNowPosition {
  if (state.inFlight?.uuid === uuid) {
    return "running";
  }
  const at = state.queued.findIndex((entry) => entry.kind === "user" && entry.uuid === uuid);
  if (at === -1) {
    return "unknown";
  }
  if (at === 0) {
    return "next";
  }
  const ahead = state.queued.slice(0, at);
  const lastRequest = ahead.findLastIndex((entry) => entry.kind === "control");
  if (lastRequest === -1) {
    return "behind-messages";
  }
  if (ahead.slice(0, lastRequest).some((entry) => entry.kind === "user")) {
    return "behind-request-and-message";
  }
  return "behind-requests";
}

/** Moves waiting message `uuid` ahead of the messages before it, behind the requests before it. */
function moveAheadOfMessages(state: CodexState, uuid: string): void {
  const at = state.queued.findIndex((entry) => entry.kind === "user" && entry.uuid === uuid);
  if (at === -1) {
    return;
  }
  const [waiting] = state.queued.splice(at, 1);
  if (waiting === undefined) {
    return;
  }
  const lastRequest = state.queued.slice(0, at).findLastIndex((entry) => entry.kind === "control");
  state.queued.splice(lastRequest + 1, 0, waiting);
}

/** What each decision does to the session, and Desktop's answer (`codex-send-now.policy.ts`). */
const CARRY_OUT = readerOf<SendNowDecision, (state: CodexState, uuid: string) => string>(
  namingEvery<SendNowDecision, (state: CodexState, uuid: string) => string>()([
    [
      "next",
      (state: CodexState, uuid: string): string => {
        moveAheadOfMessages(state, uuid);
        return APPLIED;
      },
    ],
    [
      "next-stop-running",
      (state: CodexState, uuid: string): string => {
        moveAheadOfMessages(state, uuid);
        state.inFlight?.sentNowAhead.add(uuid);
        sendOwedStop(state);
        return APPLIED;
      },
    ],
    [
      "next-stop-when-started",
      (state: CodexState, uuid: string): string => {
        moveAheadOfMessages(state, uuid);
        state.inFlight?.sentNowAhead.add(uuid);
        return APPLIED;
      },
    ],
    ["too-late", (): string => TOO_LATE],
  ]),
);

/** Sends waiting message `uuid` now as far as the session's phase and its place allow; returns Desktop's answer. */
function sendCodexMessageNowByUuid(state: CodexState, uuid: string): string {
  return CARRY_OUT(sendNowDecisionOf(codexPhaseOf(state), positionOf(state, uuid)))(state, uuid);
}

function sendCodexMessageNow(state: CodexState, { requestId, request }: CodexAsked): void {
  const uuid = stringField(request, "message_uuid");
  if (uuid === undefined || uuid.length === 0) {
    state.deps.writeLine(
      controlError(requestId, "update_queued_message: message_uuid must be a non-empty string"),
    );
    return;
  }
  const naming = codexRequestNameOf(request);
  let fields: readonly string[] = [];
  if (naming.kind === "named") {
    ({ fields } = naming);
  }
  if (stringField(request, "priority") !== "now" || fields.some((field) => !SEND_NOW_FIELDS.has(field))) {
    state.deps.writeLine(
      unsupportedReplyOf(
        requestId,
        'update_queued_message is not offered on codex for this change: it serves only priority "now" (Send now)',
      ),
    );
    return;
  }
  state.deps.writeLine(controlOk(requestId, { outcome: sendCodexMessageNowByUuid(state, uuid) }));
}

export { codexPhaseOf, sendCodexMessageNow, sendCodexMessageNowByUuid };
