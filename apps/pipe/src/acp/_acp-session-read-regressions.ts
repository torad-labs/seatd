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
];

export { READ_REGRESSIONS };
