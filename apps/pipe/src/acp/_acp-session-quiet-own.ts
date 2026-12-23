import { resultOf, type Trace } from "./_acp-model-trace.ts";
import { isHolding, liveLaunch } from "./_acp-model-world.ts";
import { desktopViewOf } from "./_acp-session-quiet-checks.ts";
import type { QuietOp } from "./_acp-session-quiet-ops.ts";
import { isCallOpen } from "./_acp-session-quiet-owed.ts";
import { noteRecord, type RecordWatch, type WrittenStep } from "./_acp-session-quiet-record.ts";
import { OWN_REPLY, type QuietRun } from "./_acp-session-quiet-run.ts";

/*
 * What the quiet model (`_acp-session-quiet-model.ts`) knows of a turn `agy` began on its own through the driver,
 * with no person's turn open, and of the driver's copy of a reply: what opens such a turn, what ends it, and whether
 * quiet would.
 */

/** The driver updates that begin a turn of `agy`'s own when no turn is open; words said (`say`) are one. */
const OWN_TURN_UPDATES: ReadonlySet<string> = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
]);
/** What ends a turn of `agy`'s own however it began; the transcript's reply ends it as `noteOwnTurn` says. */
const OWN_TURN_ENDS: ReadonlySet<QuietOp["kind"]> = new Set(["user", "interrupt", "exit"]);
/** What may come between a person's reply in the transcript's words and the driver's copy of it. */
const BEFORE_A_COPY: ReadonlySet<QuietOp["kind"]> = new Set(["quiet", "echo"]);

/** Whether a turn of `agy`'s own is open, and whether quiet would end it. */
interface OwnTurn {
  /** Whether the driver said something with no turn open and nothing has ended that turn of `agy`'s own yet. */
  isOwnTurnSaid: boolean;
  /** Whether that turn said text since its last call began or ended: its quiet then ends it once no call is open. */
  hasOwnTurnText: boolean;
  /**
   * Whether that turn said words since its last call that a step will record. A reply step the translator passes over
   * as the record of an ended turn (`_acp-session-quiet-record.ts`) does not end it: only one it reads as this turn's
   * is sure to.
   */
  hasOwnTurnWords: boolean;
  /** The words the translator awaits a record of, followed as it follows them. */
  readonly recordWatch: RecordWatch;
  /** Where in the trace that turn began: a turn's end Desktop was shown after it ended that turn. */
  ownTurnFrom: number;
}

/** Whether a turn of `agy`'s own is still open that quiet does not end: thoughts or calls alone, or a call running. */
function isOwnTurnOpen(quiet: QuietRun & OwnTurn): boolean {
  const isQuietAnEnd = quiet.hasOwnTurnText && !isCallOpen(quiet.run.world.trace);
  return quiet.isOwnTurnSaid && !isQuietAnEnd;
}

/** Whether `op` has `agy` say words. */
function isTextOp(op: QuietOp): boolean {
  return op.kind === "say" || (op.kind === "update" && op.update === "agent_message_chunk");
}

/** Whether `op` has `agy` think. */
function isThoughtOp(op: QuietOp): boolean {
  return op.kind === "update" && op.update === "agent_thought_chunk";
}

function isOwnTurnLine(op: QuietOp): boolean {
  return op.kind === "say" || (op.kind === "update" && OWN_TURN_UPDATES.has(op.update));
}

/** What `op`, about to be applied, tells of the driver's copy of a reply. */
function noteCopy(quiet: QuietRun, op: QuietOp, isHeldAtRest: boolean): void {
  if (!BEFORE_A_COPY.has(op.kind)) {
    quiet.isEchoable = false;
  }
  // A new turn or `agy` gone ends what the driver owed of a reply, and so does a step, but for one written while
  // `agy` holds the prompt the person's turn ended on: the translator draws nothing of such a step, as the driver
  // streams it.
  const isStep = op.kind === "work" || op.kind === "reply";
  if (op.kind === "user" || op.kind === "exit" || (isStep && !isHeldAtRest)) {
    quiet.isReplyOwed = false;
  }
}

/** What `op`, about to be applied, tells of a turn of `agy`'s own and of the driver's copy of a reply. */
function noteOwnTurn(quiet: QuietRun & OwnTurn, op: QuietOp): void {
  const view = desktopViewOf(quiet.run.world.trace);
  noteCopy(quiet, op, view.personTurn === undefined && isHolding(quiet.run.world));
  // A person's message, a Stop, `agy` gone or the transcript's reply of the turn's words ends a turn of `agy`'s own.
  const isPassedOver = noteRecord(quiet.recordWatch, quiet.run.world.trace, stepOf(quiet, op));
  const isOwnReply = op.kind === "reply" && quiet.hasOwnTurnWords && !isPassedOver;
  if (OWN_TURN_ENDS.has(op.kind) || isOwnReply) {
    quiet.isOwnTurnSaid = false;
  }
  // Once `agy` answered every prompt it was given, what it says is its own, though Desktop may not have been shown the
  // end of the person's turn yet: the translator draws it after that end.
  const isPersonTurnOver =
    view.personTurn === undefined ||
    (!isHolding(quiet.run.world) && isNewestPromptAnswered(quiet.run.world.trace));
  const isOwnLine = isOwnTurnLine(op) && isPersonTurnOver;
  // Once Desktop was shown the last one ended, a line said with no turn open begins another: shown its end, or told
  // `idle`. A card open at rest keeps Desktop told `requires_action` across that end, so the end itself is looked for.
  const isLastShownEnded = view.told === "idle" || isEndShownSince(quiet.run.world.trace, quiet.ownTurnFrom);
  if (isOwnLine && (!quiet.isOwnTurnSaid || isLastShownEnded)) {
    quiet.isOwnTurnSaid = true;
    quiet.ownTurnFrom = quiet.run.world.trace.length;
    quiet.hasOwnTurnText = false;
    quiet.hasOwnTurnWords = false;
  }
  noteOwnWords(quiet, op, isOwnLine && isTextOp(op));
  quiet.recordWatch.isOwnTurnOpen = quiet.isOwnTurnSaid;
}

/** The step `op` has the live `agy` write, if any: what the driver streamed of it, or a reply's own words when none. */
function stepOf(quiet: QuietRun, op: QuietOp): WrittenStep | undefined {
  if ((op.kind !== "work" && op.kind !== "reply") || liveLaunch(quiet.run.world) === undefined) {
    return undefined;
  }
  let content = quiet.streamed.join("");
  if (op.kind === "reply" && quiet.streamed.length === 0) {
    content = OWN_REPLY.join("");
  }
  return { content, isReply: op.kind === "reply" };
}

/** Whether Desktop was shown a turn's end at or after `from` in the trace. */
function isEndShownSince(trace: Trace, from: number): boolean {
  return trace.slice(from).some((event) => event.kind === "frame" && resultOf(event.line) !== undefined);
}

/** Whether the turn of `agy`'s own said text since its last call, and words a step will record. */
function noteOwnWords(quiet: OwnTurn, op: QuietOp, isOwnText: boolean): void {
  const isCallBegun = op.kind === "update" && op.update === "tool_call";
  const isCall = isCallBegun || (op.kind === "update" && op.update === "tool_call_update");
  quiet.hasOwnTurnText = (quiet.hasOwnTurnText && !isCall) || isOwnText;
  quiet.hasOwnTurnWords = (quiet.hasOwnTurnWords && !isCallBegun && op.kind !== "work") || isOwnText;
}

/** Whether `agy` answered the newest prompt it was given: the one a turn ended on and `agy` holds, if any. */
function isNewestPromptAnswered(trace: Trace): boolean {
  const newest = trace.findLast((event) => event.kind === "prompt");
  return (
    newest?.kind === "prompt" &&
    trace.some((event) => event.kind === "prompt_end" && event.prompt === newest.prompt)
  );
}

export type { OwnTurn };
export { isNewestPromptAnswered, isOwnTurnOpen, isTextOp, isThoughtOp, noteOwnTurn };
