import { resultOf, type Trace } from "./_acp-model-trace.ts";
import { isHolding } from "./_acp-model-world.ts";
import { desktopViewOf } from "./_acp-session-quiet-checks.ts";
import type { QuietOp } from "./_acp-session-quiet-ops.ts";
import { isAcpCallOpen } from "./_acp-session-quiet-owed.ts";
import type { QuietRun } from "./_acp-session-quiet-run.ts";

/*
 * What the quiet model (`_acp-session-quiet-model.ts`) knows of a turn `agy` began on its own over ACP, with no
 * person's turn open, and of ACP's copy of a reply: what opens such a turn, what ends it, and whether quiet would.
 */

/** The ACP updates that begin a turn of `agy`'s own when no turn is open; words said (`say`) are one. */
const OWN_TURN_UPDATES: ReadonlySet<string> = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
]);
/** What ends a turn of `agy`'s own however it began; the transcript's reply ends it as `noteOwnTurn` says. */
const OWN_TURN_ENDS: ReadonlySet<QuietOp["kind"]> = new Set(["user", "interrupt", "exit"]);
/** What may come between a person's reply in the transcript's words and ACP's copy of it. */
const BEFORE_A_COPY: ReadonlySet<QuietOp["kind"]> = new Set(["quiet", "echo"]);

/** Whether a turn of `agy`'s own is open, and whether quiet would end it. */
interface OwnTurn {
  /** Whether ACP said something with no turn open and nothing has ended that turn of `agy`'s own yet. */
  isOwnTurnSaid: boolean;
  /** Whether that turn said text since its last call began or ended: its quiet then ends it once no call is open. */
  hasOwnTurnText: boolean;
  /**
   * Whether that turn said words since its last call that a step will record. A reply step holding only words said
   * before the turn began is the record of an ended turn, which the translator passes over: only a reply that records
   * this turn's own words is sure to end it.
   */
  hasOwnTurnWords: boolean;
  /**
   * Where in the trace the words begin that the translator still awaits a record of: a turn's words, until a step read
   * with no person's turn open or the next person's turn begins (a message steered into the running turn is that
   * turn's, and records nothing). It awaits them even when a step in the turn recorded them.
   */
  unrecordedFrom: number;
  /** How many person's turns had begun when the last operation was applied. */
  turnsSeen: number;
  /**
   * The words awaited a record of when the turn began: a reply whose text is among them may be read as their record,
   * which the translator passes over (`pastRecentTurn`), so only such a reply is not sure to end the turn.
   */
  textBeforeTurn: string;
  /** Where in the trace that turn began: a turn's end Desktop was shown after it ended that turn. */
  ownTurnFrom: number;
}

/** Whether a turn of `agy`'s own is still open that quiet does not end: thoughts or calls alone, or a call running. */
function isOwnTurnOpen(quiet: QuietRun & OwnTurn): boolean {
  const isQuietAnEnd = quiet.hasOwnTurnText && !isAcpCallOpen(quiet.run.world.trace);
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

/** What `op`, about to be applied, tells of ACP's copy of a reply. */
function noteCopy(quiet: QuietRun, op: QuietOp, isHeldAtRest: boolean): void {
  if (!BEFORE_A_COPY.has(op.kind)) {
    quiet.isEchoable = false;
  }
  // A new turn or `agy` gone ends what ACP owed of a reply, and so does a step, but for one written while `agy` holds
  // the prompt the person's turn ended on: the translator draws nothing of such a step, as ACP streams it.
  const isStep = op.kind === "work" || op.kind === "reply";
  if (op.kind === "user" || op.kind === "exit" || (isStep && !isHeldAtRest)) {
    quiet.isReplyOwed = false;
  }
}

/** What `op`, about to be applied, tells of a turn of `agy`'s own and of ACP's copy of a reply. */
function noteOwnTurn(quiet: QuietRun & OwnTurn, op: QuietOp): void {
  const view = desktopViewOf(quiet.run.world.trace);
  noteCopy(quiet, op, view.personTurn === undefined && isHolding(quiet.run.world));
  // A person's message, a Stop, `agy` gone or the transcript's reply of the turn's words ends a turn of `agy`'s own.
  const { trace } = quiet.run.world;
  const isOwnReply =
    op.kind === "reply" && quiet.hasOwnTurnWords && !isRecordOf(quiet.textBeforeTurn, quiet.streamed);
  if (OWN_TURN_ENDS.has(op.kind) || isOwnReply) {
    quiet.isOwnTurnSaid = false;
  }
  const isOwnLine = isOwnTurnLine(op) && view.personTurn === undefined;
  // Once Desktop was shown the last one ended, a line said with no turn open begins another: shown its end, or told
  // `idle`. A card open at rest keeps Desktop told `requires_action` across that end, so the end itself is looked for.
  const isLastShownEnded = view.told === "idle" || isEndShownSince(quiet.run.world.trace, quiet.ownTurnFrom);
  if (isOwnLine && (!quiet.isOwnTurnSaid || isLastShownEnded)) {
    quiet.isOwnTurnSaid = true;
    quiet.ownTurnFrom = quiet.run.world.trace.length;
    quiet.hasOwnTurnText = false;
    quiet.hasOwnTurnWords = false;
    quiet.textBeforeTurn = saidSince(trace, quiet.unrecordedFrom);
  }
  noteOwnWords(quiet, op, isOwnLine && isTextOp(op));
  const isStepAtRest = (op.kind === "work" || op.kind === "reply") && view.personTurn === undefined;
  const isRecorded = isStepAtRest || view.turnsBegun > quiet.turnsSeen;
  quiet.turnsSeen = view.turnsBegun;
  if (isRecorded) {
    quiet.unrecordedFrom = trace.length;
  }
}

/** The words `agy` said in `trace` from `from` on. */
function saidSince(trace: Trace, from: number): string {
  let said = "";
  for (const event of trace.slice(from)) {
    if (event.kind === "said") {
      said += event.text;
    }
  }
  return said;
}

/** Whether a reply step of what ACP `streamed` is read as the record of `text`: it holds words, all found in it. */
function isRecordOf(text: string, streamed: readonly string[]): boolean {
  const said = streamed.join("").trim();
  return said.length > 0 && text.includes(said);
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
