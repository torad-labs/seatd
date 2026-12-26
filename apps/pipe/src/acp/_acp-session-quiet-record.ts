import { resultOf, type Trace, type TraceEvent } from "./_acp-model-trace.ts";
import { replyTailOf, textPastStep } from "./acp-turn-reply.policy.ts";

/*
 * The quiet model's account of the words the translator awaits a record of (its `recentTurnDedup`), kept as the
 * translator keeps it, so a reply step at rest is known to be passed over as an ended turn's record only when it is:
 * - in a person's turn, the words since its last step or call, or the last reply step's whole text when none follow
 *   it, are what the turn's end records (`finishUserTurn`), after what was awaited already;
 * - a person's turn beginning clears it (`endSelfTurnForUser`), keeping only what a turn of `agy`'s own then ending
 *   said since its last call; `agy` gone clears it the same way (`detachLiveWakeup`);
 * - a step read at rest consumes it (`pastRecentTurn`): a step of words among it is passed over and leaves what was
 *   awaited past them, and any other step, a step of no words included, leaves nothing awaited;
 * - a turn of `agy`'s own that its reply ends records what it said since its last call, or that reply's words; one
 *   that anything else ends, quiet included, records what it said since its last call (`closeSelfTurn`).
 * A person's turn ends at its result and the next begins at its first prompt, each where the trace has it, so a queued
 * turn that begins in the same operation the last one ended starts from its own words alone.
 */

interface DedupModel {
  /** What the translator awaits a record of. */
  record: string;
  /** The person's turn's words since its last step (`userTurnText`), and the last reply step's (`turnStepText`). */
  turnText: string;
  stepText: string;
  /** Whether words came since the last reply step of the person's turn. */
  isTurnTextOn: boolean;
  /** What a turn of `agy`'s own said since its last call (`ownStepText`). */
  ownText: string;
}

/** What the quiet model follows of the record across operations. */
interface RecordWatch {
  readonly dedup: DedupModel;
  /** How much of the trace was read, and whether a person's turn, or one of `agy`'s own, was open then. */
  seenTo: number;
  isPersonTurnOpen: boolean;
  isOwnTurnOpen: boolean;
}

/** A step `agy` writes: its words, and whether it is a reply or a step of calls. */
interface WrittenStep {
  readonly content: string;
  readonly isReply: boolean;
}

function newDedup(): DedupModel {
  return { record: "", turnText: "", stepText: "", isTurnTextOn: false, ownText: "" };
}

function append(dedup: DedupModel, text: string): void {
  const drawn = `${dedup.record}${text}`;
  dedup.record = "";
  if (drawn.trim().length > 0) {
    dedup.record = drawn;
  }
}

/** The record cleared, and a turn of `agy`'s own that `isOwnEnding` ends recording what it said since its last call. */
function restart(dedup: DedupModel, isOwnEnding: boolean): void {
  dedup.record = "";
  if (isOwnEnding) {
    append(dedup, dedup.ownText);
  }
  dedup.ownText = "";
}

function onWords(watch: RecordWatch, text: string): void {
  const { dedup } = watch;
  if (watch.isPersonTurnOpen) {
    if (!dedup.isTurnTextOn) {
      dedup.turnText = "";
      dedup.stepText = "";
    }
    dedup.turnText += text;
    dedup.isTurnTextOn = true;
  } else if (watch.isOwnTurnOpen) {
    dedup.ownText += text;
  }
}

/** A call begun: the words before it are its step's, in a person's turn or in one of `agy`'s own. */
function onCall(watch: RecordWatch): void {
  const { dedup } = watch;
  if (watch.isPersonTurnOpen) {
    dedup.turnText = "";
    dedup.stepText = "";
    dedup.isTurnTextOn = false;
  } else {
    dedup.ownText = "";
  }
}

/** A turn begins or ends at `event`, as Desktop is shown (`desktopViewOf`), if one does. */
function onTurnEdge(watch: RecordWatch, event: TraceEvent): void {
  if (event.kind === "prompt" && event.message !== undefined && !watch.isPersonTurnOpen) {
    restart(watch.dedup, watch.isOwnTurnOpen);
    watch.isPersonTurnOpen = true;
    return;
  }
  if (event.kind !== "frame") {
    return;
  }
  const result = resultOf(event.line);
  if (result === undefined) {
    return;
  }
  if (!watch.isPersonTurnOpen) {
    // A turn of `agy`'s own ended. What its reply step recorded already (`readAtRest`) is said no more.
    append(watch.dedup, watch.dedup.ownText);
    watch.dedup.ownText = "";
  } else if (result.uuid !== null) {
    endPersonTurn(watch.dedup);
    watch.isPersonTurnOpen = false;
  }
}

/** Follows the trace written since the last operation, in order: turns begun and ended, words, calls, `agy` gone. */
function catchUp(watch: RecordWatch, trace: Trace): void {
  for (const event of trace.slice(watch.seenTo)) {
    if (event.kind === "said") {
      onWords(watch, event.text);
    } else if (event.kind === "update" && event.update === "tool_call") {
      onCall(watch);
    } else if (event.kind === "exited") {
      restart(watch.dedup, watch.isOwnTurnOpen);
    } else {
      onTurnEdge(watch, event);
    }
  }
  watch.seenTo = trace.length;
}

function endPersonTurn(dedup: DedupModel): void {
  const past = textPastStep(dedup.turnText, dedup.stepText);
  if (past.trim().length > 0) {
    append(dedup, past);
  } else {
    append(dedup, dedup.turnText);
  }
  dedup.turnText = "";
  dedup.stepText = "";
  dedup.isTurnTextOn = false;
}

/** A step read at rest; whether the translator passes over it as the record of a turn that ended. */
function readAtRest(watch: RecordWatch, step: WrittenStep): boolean {
  const { dedup } = watch;
  const said = step.content.trim();
  const drawn = dedup.record;
  dedup.record = "";
  const at = drawn.indexOf(said);
  const isPassedOver = said.length > 0 && at !== -1;
  if (isPassedOver && drawn.slice(at + said.length).trim().length > 0) {
    dedup.record = drawn.slice(at + said.length);
  }
  if (watch.isOwnTurnOpen && !step.isReply) {
    dedup.ownText = textPastStep(dedup.ownText, step.content);
  } else if (watch.isOwnTurnOpen && !isPassedOver) {
    let ownSaid = dedup.ownText;
    if (ownSaid.length === 0) {
      ownSaid = step.content;
    }
    append(dedup, ownSaid);
    dedup.ownText = "";
  }
  return isPassedOver;
}

/** A step read in the person's turn: a reply, which the turn's end draws whole (`drawReplyTail`), or a step of calls. */
function readInTurn(dedup: DedupModel, step: WrittenStep): void {
  if (step.isReply) {
    let drawn = "";
    if (dedup.isTurnTextOn) {
      drawn = dedup.turnText;
    }
    dedup.turnText = drawn + replyTailOf(drawn, step.content);
    dedup.stepText = step.content;
    dedup.isTurnTextOn = false;
    return;
  }
  dedup.turnText = textPastStep(dedup.turnText, step.content);
  dedup.stepText = "";
}

/**
 * Brings the record up to the operation about to be applied, then reads `step`, the step it writes, if any: whether
 * the translator passes that step over as an ended turn's record.
 */
function noteRecord(watch: RecordWatch, trace: Trace, step: WrittenStep | undefined): boolean {
  catchUp(watch, trace);
  if (step === undefined) {
    return false;
  }
  if (watch.isPersonTurnOpen) {
    readInTurn(watch.dedup, step);
    return false;
  }
  return readAtRest(watch, step);
}

export type { DedupModel, RecordWatch, WrittenStep };
export { newDedup, noteRecord };
