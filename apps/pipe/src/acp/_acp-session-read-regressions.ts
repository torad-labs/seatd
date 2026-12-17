import { OFFERED_MODELS, UNOFFERED_MODEL } from "./_acp-model-config.ts";
import type { Regression } from "./_acp-session-model-regressions.ts";

/*
 * Sequences that showed a person's steered message shown, given again or credited wrongly around `agy`'s reads of it,
 * kept after the fix and run on every check, as `REGRESSIONS` are: the reads of an `agy` that exited and the one that
 * resumed its conversation.
 */

const READ_REGRESSIONS: readonly Regression[] = [
  {
    name: "#87: a message steered into a turn whose agy exits before reading it is read by the agy resuming the conversation",
    ops: [{ kind: "user", priority: "later" }, { kind: "user" }, { kind: "exit", isPromptFirst: false }],
  },
  {
    name: "#87: the same, agy answering the steered prompt as it exits",
    ops: [{ kind: "user" }, { kind: "user" }, { kind: "exit" }],
  },
  {
    name: "a message agy exited holding unread is given again when the next agy fails the turn's later prompt",
    ops: [
      { kind: "user" },
      { kind: "user" },
      { kind: "exit", isPromptFirst: false },
      { kind: "user" },
      { kind: "finish", end: "failed" },
      { kind: "finish", end: "failed" },
    ],
  },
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
      { kind: "exit", isPromptFirst: false },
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
    name: "two messages an exiting agy held unread are given again with the turn's message to the agy resuming it",
    ops: [
      { kind: "user" },
      { kind: "user" },
      { kind: "user" },
      { kind: "exit", isPromptFirst: false },
      { kind: "read", isCut: false },
      { kind: "read", isCut: false },
      { kind: "read", isCut: false },
      { kind: "read", isCut: false },
      { kind: "finish", end: "end_turn" },
    ],
  },
];

/*
 * Messages `agy` was stopped holding unread: given again as one prompt, the first opening the turn, each shown once at
 * `agy`'s read. A Stop's turn ends as a success saying cancelled, which an exception excuses (#90), so these hold every
 * invariant no exception excuses.
 */
const HELD_REGRESSIONS: readonly Regression[] = [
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
      { kind: "exit", isPromptFirst: false },
    ],
  },
];

export { HELD_REGRESSIONS, READ_REGRESSIONS };
