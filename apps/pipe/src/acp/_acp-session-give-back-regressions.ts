import { DEFAULT_FLAGS } from "./_acp-model-config.ts";
import type { Regression } from "./_acp-session-model-regressions.ts";
import { bothWays } from "./_acp-session-read-regressions.ts";

/*
 * The bound on giving a message `agy` let go of unread again: no third give to one `agy` with no read of its own seen
 * since the first, and none to an `agy` that read it. An `agy` started in place of one that exited holding it was not
 * given it, and is, as the opening message of a turn `agy` was lost in is (#87). A give-back is counted against the
 * `agy` that held the message, the read table's owner, and the bound asks whether the `agy` it would go to is that one:
 * the live one, unless the turn ended with it gone. A Stop's turn ends as Claude Code's does, with an error result (#90), and
 * #87 gives an opener again, which a named exception excuses; nothing excuses a third give.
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
    name:
      "a message Desktop was shown as it was steered into a turn agy had not read for yet, given again to the next " +
      "agy as the turn's own, ends its turn with its result (seed 495796636, shrunk)",
    ops: [
      { kind: "user" },
      { kind: "ask", method: "session/request_permission", isIdReused: false, isUnread: true },
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "deliver" },
      { kind: "answer", pick: 0, isAllowed: false },
      { kind: "exit", isPromptFirst: false },
      { kind: "finish", end: "cancelled" },
    ],
  },
  {
    name:
      "a steered message given with the turn's own to the agy resuming it, shown at a cut read of the copy the lost " +
      "one kept, is not given again when that turn is stopped (seed -18580076, shrunk)",
    ops: [
      { kind: "user" },
      { kind: "read", isCut: true },
      { kind: "user", priority: "later" },
      { kind: "user" },
      { kind: "finish", end: "end_turn" },
      { kind: "exit", isPromptFirst: false },
      { kind: "read", isCut: true },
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
  {
    name:
      "a message given back once, let go of unread again with no read of the agy's own since the turn end that gave " +
      "it back, is not given a third time: a read before that end the give-back already answered (seed 5252, shrunk)",
    ops: [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "user" },
      { kind: "user" },
      { kind: "deliver" },
      { kind: "read", isCut: false },
      { kind: "finish", end: "cancelled" },
      { kind: "finish", end: "cancelled" },
    ],
    flags: { ...DEFAULT_FLAGS, effort: "low" },
  },
  {
    name:
      "a message lost with an exited agy goes to the agy started in its place, whose reads cannot be seen, at most " +
      "twice: the third Stop gives it nothing, however the message waits unread (unreadAtEnd, isReadWatchable)",
    ops: [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "exit", isPromptFirst: false },
      { kind: "interrupt" },
      { kind: "finish", end: "cancelled" },
      { kind: "interrupt" },
      { kind: "finish", end: "cancelled" },
      { kind: "interrupt" },
      { kind: "finish", end: "cancelled" },
    ],
  },
  {
    name:
      "a read of the agy's own prompt after a message was given back to it is new evidence: the message, let go of " +
      "unread again, is given to it once more (seed 202 with the bound's read clause removed, shrunk)",
    ops: [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "finish", end: "end_turn" },
      { kind: "user" },
      { kind: "user" },
      { kind: "finish", end: "cancelled" },
      { kind: "read", isCut: false },
      { kind: "finish", end: "cancelled" },
    ],
  },
  {
    name:
      "a message given back as its own turn, whose prompt agy answers end_turn with a steer after it that agy refuses, " +
      "is answered by its turn's result and not given again: only agy letting go of it, stopped or gone, gives it " +
      "back (seed 404 with that clause of isGivenBack removed, shrunk)",
    ops: [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "exit", isPromptFirst: false },
      { kind: "exit", isPromptFirst: false },
      { kind: "user" },
      { kind: "finish", end: "failed" },
    ],
    flags: { ...DEFAULT_FLAGS, effort: "low" },
  },
  {
    name:
      "a message given to the agy started after an exit in a prompt agy answered with an internal error, then " +
      "cancelled unread again, was held by that agy twice: an error on a prompt it took is not a refusal at the " +
      "door, and it is spent, not given a third time (seed 5252 at 30000 runs, shrunk)",
    ops: [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "user" },
      { kind: "exit", isPromptFirst: false },
      { kind: "finish", end: "failed" },
      { kind: "finish", end: "cancelled" },
    ],
    flags: { ...DEFAULT_FLAGS, effort: "low" },
  },
  {
    name:
      "a message given back and let go of unread again in a turn the person stopped, whose newest prompt agy turned " +
      "away, is answered as stopped: the Stop, not the prompt's own ending, stopped it (seed 202 at 30000 runs, shrunk)",
    ops: [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "user" },
      { kind: "user" },
      { kind: "finish", end: "failed" },
      { kind: "interrupt" },
      { kind: "finish", end: "failed" },
    ],
  },
  {
    name:
      "under steer_cancelled, an own read after a mid-turn cancelled prompt and before the turn ends is new evidence " +
      "for giving the message back (seed 1963027039, shrunk)",
    ops: [
      { kind: "user" },
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "user" },
      { kind: "finish", end: "failed" },
      { kind: "deliver" },
      { kind: "read", isCut: false },
      { kind: "finish", end: "cancelled" },
    ],
    flags: { ...DEFAULT_FLAGS, agentVariant: "steer_cancelled" },
  },
  {
    // Desktop was asked to allow a tool in the turn the message was first given in; it is the same turn when given again.
    name:
      "a message given again in a turn Desktop was shown work of is not resent when agy exits, though it drew " +
      "nothing since (seed -593645539, shrunk)",
    ops: [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "exit", isPromptFirst: false },
      { kind: "ask", method: "session/request_permission", isIdReused: false, isUnread: true },
      { kind: "finish", end: "cancelled" },
      { kind: "read", isCut: false },
      { kind: "read", isCut: false },
      { kind: "exit", isPromptFirst: false },
    ],
    flags: { ...DEFAULT_FLAGS, effort: undefined, agentVariant: "queue" },
  },
  {
    // The same with the ask read before agy cancels, so its whole card is drawn before the message is given again.
    name:
      "a message given again in a turn Desktop was shown a whole card of is not resent when agy exits, though it " +
      "drew nothing since",
    ops: [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "exit", isPromptFirst: false },
      { kind: "ask", method: "session/request_permission", isIdReused: false, isUnread: false },
      { kind: "finish", end: "cancelled" },
      { kind: "read", isCut: false },
      { kind: "read", isCut: false },
      { kind: "exit", isPromptFirst: false },
    ],
    flags: { ...DEFAULT_FLAGS, effort: undefined, agentVariant: "queue" },
  },
  {
    name:
      "a message given back when agy exits with an ask the session has not read yet is not resent when the next agy, " +
      "having read it, exits too: the ask, drawn after that first exit, is its turn's work",
    ops: [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "exit", isPromptFirst: false },
      { kind: "ask", method: "session/request_permission", isIdReused: false, isUnread: true },
      { kind: "exit", isPromptFirst: false },
      { kind: "read", isCut: false },
      { kind: "exit", isPromptFirst: false },
    ],
    flags: { ...DEFAULT_FLAGS, effort: undefined, agentVariant: "queue" },
  },
];

const GIVE_BACK_REGRESSIONS = bothWays(GIVE_BACK_SEQUENCES);

export { GIVE_BACK_REGRESSIONS };
