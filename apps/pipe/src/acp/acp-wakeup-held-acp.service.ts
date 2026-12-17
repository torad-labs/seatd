import type { JsonRecord } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";
import { trackAcpUpdateState } from "./acp-wakeup-acp-state.service.ts";
import { armAcpIdleTimer, openSelfTurn, type WakeupState } from "./acp-wakeup-state.service.ts";

/*
 * What `agy` says over ACP while no turn is open and its transcript has not said `agy` is at work. ACP alone opens no
 * turn: a line there may be the late end of a turn that already ended (a thought, the rest of a reply `agy` cut short
 * in its transcript), and a turn opened on it would have nothing certain to end it, so Desktop would show `agy`
 * running for good. Such lines are held. When `agy`'s transcript then writes a step outside any turn, `agy` went on by
 * itself: the turn opens, the held lines are drawn in it in their order, and ACP draws the rest of it live until the
 * transcript's reply ends it. A step the transcript wrote before ACP said anything of it lets ACP's next line open the
 * turn at once. A wake (`agy` reading a task's report) read late is drawn from them: they were its first words. A
 * person's message draws them in a turn of `agy`'s own that the message ends at once, so nothing `agy` said is lost
 * and nothing is left running; so does a Stop, which ends that turn as stopped, `agy`'s loss or the session's close.
 * Where no transcript can be read (`--agy-reads=off`, no home, a store `agy` does not keep where it is looked for),
 * this is all there is: what `agy` does on its own is shown when the person next writes, stops it, or `agy` or the
 * session ends, never as a turn nothing would end.
 */

/** The updates with which `agy` begins saying something of its own. */
const SELF_TURN_TRIGGERS: ReadonlySet<string> = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
]);
/** More than any step `agy` streams before its transcript writes it; past this a held line is dropped, not kept. */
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
  }
  return true;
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

export { drawAcpLine, drawHeldAcp, forgetHeldAcp, holdAcpLine, SELF_TURN_TRIGGERS };
