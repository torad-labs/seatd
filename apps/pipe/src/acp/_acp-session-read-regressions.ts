import { OFFERED_MODELS, UNOFFERED_MODEL } from "./_acp-model-config.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";
import type { Regression } from "./_acp-session-model-regressions.ts";

const USER: ModelOp = { kind: "user" };
const READ: ModelOp = { kind: "read", isCut: false };
const EXIT: ModelOp = { kind: "exit" };
const STOP: ModelOp = { kind: "interrupt" };
const CANCEL: ModelOp = { kind: "finish", end: "cancelled" };

/*
 * Sequences that showed a person's steered message shown, given again or credited wrongly around `agy`'s reads of it,
 * kept after the fix and run on every check, as `REGRESSIONS` are: the reads of an `agy` that exited and the one that
 * resumed its conversation.
 */

const READ_REGRESSIONS: readonly Regression[] = [
  {
    name: "#87: a message steered into a turn whose agy exits before reading it is read by the agy resuming the conversation",
    ops: [{ kind: "user", priority: "later" }, { kind: "user" }, { kind: "exit" }],
  },
  {
    name: "#87: the same, agy answering the steered prompt as it exits",
    ops: [{ kind: "user" }, { kind: "user" }, { kind: "exit" }],
  },
  {
    name: "#87: a steered message agy read before exiting ends the turn as an error and neither message is resent",
    ops: [USER, USER, READ, READ, EXIT],
  },
  {
    name: "#87: an opener agy read before taking a steer and exiting is not resent; the unread steer runs next",
    ops: [USER, READ, USER, { kind: "exit" }],
  },
  {
    name: "two messages an exiting agy held unread are given again with the turn's message to the agy resuming it",
    ops: [USER, USER, USER, EXIT, READ, READ, READ, READ, { kind: "finish", end: "end_turn" }],
  },
];

/** Reads of messages given again after the `agy` that held them was lost or its turn ended. */
const REGIVEN_READ_REGRESSIONS: readonly Regression[] = [
  {
    name:
      "a cut read of a message given again to the agy resuming its conversation is that message's, not a later one's " +
      "whose text starts the same",
    ops: [
      { kind: "user", priority: "later" },
      { kind: "user" },
      { kind: "user", priority: "later" },
      { kind: "control", subtype: "add_directory" },
      { kind: "control", subtype: "add_directory" },
      { kind: "initialize" },
      { kind: "control", subtype: "add_directory" },
      { kind: "exit" },
      { kind: "drain", canInterrupt: false },
      { kind: "control", subtype: "add_directory" },
      { kind: "user" },
      { kind: "read", isCut: true },
      { kind: "read", isCut: true },
      { kind: "finish", end: "failed" },
      { kind: "read", isCut: true },
    ],
  },
  {
    name: "a message agy exited holding unread is given again when the next agy fails the turn's later prompt",
    ops: [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "exit" },
      { kind: "user" },
      { kind: "finish", end: "failed" },
      { kind: "finish", end: "failed" },
    ],
  },
  {
    name:
      "a read agy cut short of a prompt whose turn is over is not the read of a later message whose text starts the " +
      "same: that message is shown at its own read or the turn's end, never early (seed -1620254491, shrunk)",
    ops: [
      { kind: "user", priority: "later" },
      { kind: "set_model", isOffered: false, pick: 0 },
      { kind: "set_model", isOffered: false, pick: 0 },
      { kind: "exit" },
      { kind: "send_now", pick: 0 },
      { kind: "set_model", isOffered: false, pick: 0 },
      { kind: "ask", ask: "leave", isUnread: false },
      { kind: "user" },
      { kind: "user", priority: "later" },
      { kind: "user" },
      { kind: "finish", end: "cancelled" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "read", isCut: true },
    ],
  },
];

/*
 * Messages `agy` was stopped holding unread: given again as one prompt, the first opening the turn, each shown once at
 * `agy`'s read. A Stop's turn ends with an error result, as Claude Code's does (#90), and these hold every invariant no
 * exception excuses.
 */
const HELD_REGRESSIONS: readonly Regression[] = [
  {
    name: "#87: a message joined behind an opener in one prompt and read before exit is not dropped in a revived success",
    ops: [USER, READ, USER, USER, STOP, CANCEL, READ, READ, READ, EXIT],
  },
  {
    name: "two messages agy was stopped holding unread are given again as one prompt, each acted on and shown once",
    ops: [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "user" },
      { kind: "interrupt" },
      { kind: "finish", end: "cancelled" },
      { kind: "read", isCut: false },
      { kind: "read", isCut: false },
      { kind: "read", isCut: false },
      { kind: "finish", end: "end_turn" },
    ],
  },
  {
    name: "three messages agy was stopped holding unread are given again as one prompt, each acted on and shown once",
    ops: [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "user" },
      { kind: "user" },
      { kind: "interrupt" },
      { kind: "finish", end: "cancelled" },
      { kind: "read", isCut: false },
      { kind: "read", isCut: false },
      { kind: "read", isCut: false },
      { kind: "read", isCut: false },
      { kind: "finish", end: "end_turn" },
    ],
  },
  {
    name: "two messages agy was stopped holding are given again as one prompt, and stopped again before agy reads it",
    ops: [
      { kind: "user" },
      { kind: "user" },
      { kind: "user" },
      { kind: "interrupt" },
      { kind: "finish", end: "cancelled" },
      { kind: "interrupt" },
      { kind: "finish", end: "cancelled" },
      { kind: "read", isCut: false },
      { kind: "read", isCut: false },
      { kind: "read", isCut: false },
      { kind: "read", isCut: false },
      { kind: "finish", end: "end_turn" },
    ],
  },
  {
    name:
      "a message given again with another, read in that prompt, is not given again when agy exits holding a later " +
      "steer (seed -1512908564, shrunk)",
    flags: { model: OFFERED_MODELS[0]?.desktop ?? UNOFFERED_MODEL, effort: "low" },
    ops: [
      { kind: "user" },
      { kind: "user" },
      { kind: "user" },
      { kind: "finish", end: "cancelled" },
      { kind: "read", isCut: false },
      { kind: "read", isCut: false },
      { kind: "read", isCut: true },
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "exit" },
    ],
  },
  {
    name:
      "with no read of agy's seen, a message steered in and lost with agy after a Stop is told stopped by the " +
      "turn's result, as before reads were watched (seeds 216005069 and -1841811935, shrunk)",
    ops: [{ kind: "user" }, { kind: "user" }, { kind: "interrupt" }, { kind: "exit" }],
  },
  {
    name:
      "a message an agy exited holding unread, given to the next agy as its turn's own and let go of unread again as " +
      "that agy exits too, is given back once more, not reported as a message that could not run (seed 681162957, " +
      "shrunk)",
    flags: { model: OFFERED_MODELS[0]?.desktop ?? UNOFFERED_MODEL, effort: "low" },
    ops: [
      { kind: "user", priority: "later" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "ask", ask: "leave", isUnread: false },
      { kind: "exit" },
      { kind: "ask", ask: "leave", isUnread: false },
      { kind: "exit" },
    ],
  },
];

export { HELD_REGRESSIONS, READ_REGRESSIONS, REGIVEN_READ_REGRESSIONS };
