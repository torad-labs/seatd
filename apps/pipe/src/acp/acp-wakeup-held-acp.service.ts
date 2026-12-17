import type { JsonRecord } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";
import { trackAcpUpdateState } from "./acp-wakeup-acp-state.service.ts";
import { armAcpIdleTimer, openSelfTurn, type WakeupState } from "./acp-wakeup-state.service.ts";

/*
 * What `agy` says over ACP while no turn is open, once a step of this session's transcript has been read (before that,
 * ACP opens and ends `agy`'s own turns itself: `acp-wakeup.service.ts`). ACP alone then opens no turn: a line may be
 * the late end of a turn that already ended (a thought, the rest of a reply `agy` cut short in its transcript), and a
 * turn opened on it would have nothing certain to end it, so Desktop would show `agy` running for good. Such lines are
 * held. When the transcript then writes a step outside any turn, `agy` went on by itself: the turn opens, the held
 * lines are drawn in it in their order, and ACP draws the rest live until the transcript's reply ends it. A step the
 * transcript wrote before ACP said anything of it lets ACP's next line open the turn at once; so many lines that only
 * work can be saying them open it too. A wake (`agy` reading a task's report) read late is drawn from them: they were
 * its first words. A person's turn draws them first, inside it, so the turn has one result; `agy`'s loss or the
 * session's close draws them in a turn closed at once. A Stop with no turn open leaves them held. Every line held is
 * drawn once.
 */

/** The updates with which `agy` begins saying something of its own. */
const SELF_TURN_TRIGGERS: ReadonlySet<string> = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
]);
/** More than any step `agy` streams before its transcript writes it; past this `agy` is plainly at work. */
const MAX_HELD_LINES = 2000;

/** Whether the line is held while no turn is open: one that begins `agy` saying something, or the next of a held call. */
function isHeldLine(state: WakeupState, kind: string, update: JsonRecord): boolean {
  if (SELF_TURN_TRIGGERS.has(kind)) {
    return true;
  }
  const toolCallId = stringField(update, "toolCallId");
  return (
    kind === "tool_call_update" &&
    toolCallId !== undefined &&
    state.heldAcp.some((held: JsonRecord): boolean => stringField(held, "toolCallId") === toolCallId)
  );
}

/** Holds an ACP line said while no turn is open; true when it was one to hold. */
function holdAcpLine(state: WakeupState, kind: string, update: JsonRecord): boolean {
  if (state.isTranscriptAhead || !isHeldLine(state, kind, update)) {
    return false;
  }
  if (state.heldAcp.length < MAX_HELD_LINES) {
    state.heldAcp.push(update);
    return true;
  }
  // So much said is `agy` at work: what was held is drawn, then this line, and ACP draws the rest live. Nothing is lost.
  drawHeldAcp(state);
  drawAcpLine(state, kind, update);
  return true;
}

/** A person's turn began: what `agy` said on its own while no turn was open is drawn first, inside that turn. */
function drawHeldInUserTurn(state: WakeupState): void {
  const { live } = state.session;
  state.isTranscriptAhead = false;
  if (live === undefined) {
    return;
  }
  for (const update of state.heldAcp.splice(0)) {
    live.drawer.onUpdate(update, "acp");
  }
}

function forgetHeldAcp(state: WakeupState): void {
  state.heldAcp.length = 0;
  state.isTranscriptAhead = false;
}

/** Draws an ACP line in the turn `agy` began on its own, opening that turn over ACP if it is not open yet. */
function drawAcpLine(state: WakeupState, kind: string, update: JsonRecord): void {
  const live = openSelfTurn(state, "acp");
  state.isTranscriptAhead = false;
  if (live === undefined) {
    return;
  }
  trackAcpUpdateState(state, kind, update);
  live.drawer.onUpdate(update, "acp");
  armAcpIdleTimer(state);
}

/**
 * `agy`'s transcript wrote a step outside any turn: when ACP said something first, the turn opens over ACP with what
 * it said, in order. True when it did, so the step is read into that turn.
 */
function drawHeldAcp(state: WakeupState): boolean {
  const held = state.heldAcp.splice(0);
  for (const update of held) {
    drawAcpLine(state, stringField(update, "sessionUpdate") ?? "", update);
  }
  return held.length > 0 && state.selfTurnSource === "acp";
}

export { drawAcpLine, drawHeldAcp, drawHeldInUserTurn, forgetHeldAcp, holdAcpLine, SELF_TURN_TRIGGERS };
