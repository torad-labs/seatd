import { DEFAULT_FLAGS, OFFERED_MODELS, UNOFFERED_MODEL } from "./_acp-model-config.ts";
import type { Regression } from "./_acp-session-model-regressions.ts";

/*
 * Sequences that showed a person's steered message shown, given again or credited wrongly around `agy`'s reads of it,
 * kept after the fix and run on every check, as `REGRESSIONS` are: the reads of an `agy` that exited and the one that
 * resumed its conversation.
 */

/**
 * Each sequence in which an `agy` exits, run both ways the next one may read what it held unread (`isLostCopyRead`),
 * since which a real one does is not known; the others once.
 */
function bothWays(regressions: readonly Regression[]): readonly Regression[] {
  return regressions.flatMap((regression): Regression[] => {
    if (!regression.ops.some((op) => op.kind === "exit")) {
      return [regression];
    }
    const ways: readonly [boolean, string][] = [
      [false, "does not read"],
      [true, "reads"],
    ];
    return ways.map(([isLostCopyRead, does]) => ({
      ...regression,
      name: `${regression.name} (the next agy ${does} the lost one's copies)`,
      flags: { ...(regression.flags ?? DEFAULT_FLAGS), isLostCopyRead },
    }));
  });
}

const READ_SEQUENCES: readonly Regression[] = [
  {
    name: "#87: a message steered into a turn whose agy exits before reading it is read by the agy resuming the conversation",
    ops: [{ kind: "user", priority: "later" }, { kind: "user" }, { kind: "exit", isPromptFirst: false }],
  },
  {
    name: "#87: the same, agy answering the steered prompt as it exits",
    ops: [{ kind: "user" }, { kind: "user" }, { kind: "exit" }],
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

/**
 * Reads of the copies `agy`s lost on the conversation kept, which are the read only of a message the `agy` reading them
 * was given again, whether they come or not. A turn `agy` ends as cancelled is a success saying so (#90), and the
 * opening message of a turn `agy` was lost in is given again (#87), which named exceptions excuse. So is the copy an
 * `agy` keeps of a prompt it ended cancelled on its own, which it reads after that end.
 */
const LOST_COPY_SEQUENCES: readonly Regression[] = [
  {
    name:
      "a cut read of the copy a lost agy kept, which the prompt given again with a later message starts as, is the " +
      "read of every message either carried (seed 778496502, shrunk)",
    ops: [
      { kind: "user" },
      { kind: "interrupt" },
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "finish", end: "end_turn" },
      { kind: "exit", isPromptFirst: false },
      { kind: "read", isCut: true },
    ],
  },
  {
    name: "a message agy exited holding unread is given again when the next agy fails the turn's later prompt",
    ops: [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "exit", isPromptFirst: false },
      { kind: "user" },
      { kind: "finish", end: "failed" },
      { kind: "finish", end: "failed" },
    ],
  },
  {
    name:
      "a message steered in after two agys were lost on the conversation is shown at its own read, not at the read " +
      "of a copy either kept (seed 759206778, shrunk)",
    ops: [
      { kind: "user" },
      { kind: "exit", isPromptFirst: false },
      { kind: "user", priority: "later" },
      { kind: "exit", isPromptFirst: false },
      { kind: "read", isCut: false },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "read", isCut: false },
    ],
  },
  {
    name:
      "a read of the copy a lost agy kept of a message given again with the turn's own is that message's read " +
      "(seed 192979869, shrunk)",
    ops: [
      { kind: "user", priority: "later" },
      { kind: "read", isCut: true },
      { kind: "user" },
      { kind: "exit", isPromptFirst: false },
      { kind: "read", isCut: false },
      { kind: "finish", end: "cancelled" },
    ],
  },
  {
    name:
      "a steered message whose prompt agy ended cancelled on its own, read only after that end, is not given again: " +
      "that read is agy reading the copy it kept, which says nothing of whether it acted",
    ops: [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "ask", method: "session/request_permission", isIdReused: true, isUnread: true },
      { kind: "withdraw", pick: 0 },
      { kind: "user" },
      { kind: "finish", end: "cancelled" },
      { kind: "read", isCut: true },
    ],
    flags: { ...DEFAULT_FLAGS, effort: "low" },
  },
  {
    name:
      "a read agy cut short of a prompt whose turn is over is not the read of a later message whose text starts the " +
      "same: that message is shown at its own read or the turn's end, never early (seed -1620254491, shrunk)",
    ops: [
      { kind: "user", priority: "later" },
      { kind: "set_model", isOffered: false, pick: 0 },
      { kind: "set_model", isOffered: false, pick: 0 },
      { kind: "exit", isPromptFirst: false },
      { kind: "send_now", pick: 0 },
      { kind: "set_model", isOffered: false, pick: 0 },
      { kind: "ask", method: "session/request_permission", isIdReused: false, isUnread: false },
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
 * `agy`'s read. A Stop's turn ends as a success saying cancelled, which an exception excuses (#90), so these hold every
 * invariant no exception excuses.
 */
const HELD_SEQUENCES: readonly Regression[] = [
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
  {
    name:
      "with no read of agy's seen, a message steered in and lost with agy after a Stop is told stopped by the " +
      "turn's result, as before reads were watched (seeds 216005069 and -1841811935, shrunk)",
    ops: [{ kind: "user" }, { kind: "user" }, { kind: "interrupt" }, { kind: "exit", isPromptFirst: false }],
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
      { kind: "ask", method: "session/request_permission", isIdReused: false, isUnread: false },
      { kind: "exit", isPromptFirst: false },
      { kind: "ask", method: "session/request_permission", isIdReused: false, isUnread: false },
      { kind: "exit", isPromptFirst: false },
    ],
  },
  {
    name:
      "a steered message whose prompt agy cancelled on its own, with no Stop, while a question it then withdrew held " +
      "the next one back, is given once, as on main, though agy's finish of that later prompt is no read of it " +
      "(seed 1544131808, shrunk)",
    flags: { model: OFFERED_MODELS[0]?.desktop ?? UNOFFERED_MODEL, effort: "low" },
    ops: [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "ask", method: "session/request_permission", isIdReused: false, isUnread: true },
      { kind: "user" },
      { kind: "withdraw", pick: 0 },
      { kind: "finish", end: "cancelled" },
    ],
  },
];

const READ_REGRESSIONS = bothWays(READ_SEQUENCES);
const LOST_COPY_REGRESSIONS = bothWays(LOST_COPY_SEQUENCES);
const HELD_REGRESSIONS = bothWays(HELD_SEQUENCES);

export { bothWays, HELD_REGRESSIONS, LOST_COPY_REGRESSIONS, READ_REGRESSIONS };
