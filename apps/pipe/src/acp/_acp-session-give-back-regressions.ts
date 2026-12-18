import { DEFAULT_FLAGS } from "./_acp-model-config.ts";
import type { Regression } from "./_acp-session-model-regressions.ts";
import { bothWays } from "./_acp-session-read-regressions.ts";

/*
 * The bound on giving a message `agy` let go of unread again: no third give to one `agy` with no read of its own seen
 * since the first, and none to an `agy` that read it. An `agy` started in place of one that exited holding it was not
 * given it, and is, as the opening message of a turn `agy` was lost in is (#87). A give-back is counted against the
 * `agy` that held the message, the read table's owner, and the bound asks whether the `agy` it would go to is that one:
 * the live one, unless the turn ended with it gone. A Stop's turn ends as a success saying cancelled (#90) and #87
 * gives an opener again, which named exceptions excuse; nothing excuses a third give.
 */

const GIVE_BACK_SEQUENCES: readonly Regression[] = [
  {
    name:
      "a message an exited agy held unread, given after a Stop to the agy started in its place, which cancels it " +
      "unread, is given back to that agy once more: the give is counted against the agy that let the message go, not " +
      "the one started before the turn's end, which has had it once (seed 1362677747, shrunk)",
    ops: [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "slow_open", isSlow: true },
      { kind: "exit", isPromptFirst: false },
      { kind: "interrupt" },
      { kind: "finish", end: "end_turn" },
      { kind: "finish", end: "cancelled" },
    ],
  },
  {
    name:
      "a message the same agy let go of unread twice, the second time by exiting, is given to the agy started in its " +
      "place, as the opening message of a turn agy was lost in is: the bound is no third give to one agy",
    ops: [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user", priority: "later" },
      { kind: "user" },
      { kind: "interrupt" },
      { kind: "finish", end: "cancelled" },
      { kind: "finish", end: "cancelled" },
      { kind: "slow_open", isSlow: true },
      { kind: "exit", isPromptFirst: false },
      { kind: "interrupt" },
      { kind: "finish", end: "end_turn" },
      { kind: "finish", end: "cancelled" },
      { kind: "finish", end: "cancelled" },
    ],
  },
  {
    name:
      "a message given back to an agy that exits holding it unread goes to the next agy, though the turn ends on the " +
      "one that exited: the next was never given it (seed 1362677747 under the bound per agy, shrunk)",
    ops: [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "finish", end: "cancelled" },
      { kind: "interrupt" },
      { kind: "exit", isPromptFirst: false },
    ],
    flags: { ...DEFAULT_FLAGS, effort: "low" },
  },
  {
    name: "a message the same agy let go of unread at two Stops, with no read of its own between, is not given it again",
    ops: [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "user" },
      { kind: "interrupt" },
      { kind: "finish", end: "cancelled" },
      { kind: "interrupt" },
      { kind: "finish", end: "cancelled" },
    ],
  },
  {
    name: "a steered message agy read before a Stop is not given to it again, at that Stop or the next",
    ops: [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "interrupt" },
      { kind: "finish", end: "cancelled" },
      { kind: "user" },
      { kind: "interrupt" },
      { kind: "finish", end: "cancelled" },
    ],
  },
];

const GIVE_BACK_REGRESSIONS = bothWays(GIVE_BACK_SEQUENCES);

export { GIVE_BACK_REGRESSIONS };
