import { DEFAULT_FLAGS, OFFERED_MODELS, UNOFFERED_MODEL } from "./_acp-model-config.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";
import { QUEUE_REGRESSIONS } from "./_acp-session-model-queue-regressions.ts";
import type { Regression } from "./_acp-session-model-regressions.ts";

/*
 * The seeds the 20x50,000 sweep on the published head showed, kept as named sequences and run on every check. The
 * ones whose every invariant holds are `SWEEP_REGRESSIONS`; the ones whose only violation a named exception excuses are
 * `SWEEP_EXCUSED_REGRESSIONS`.
 */

const NEON_NAME: string = OFFERED_MODELS[0]?.desktop ?? UNOFFERED_MODEL;
const SLOW_OPEN: ModelOp = { kind: "slow_open", isSlow: true };
const LATER: ModelOp = { kind: "user", priority: "later" };
const USER: ModelOp = { kind: "user" };

const SWEEP_REGRESSIONS: readonly Regression[] = [
  ...QUEUE_REGRESSIONS,
  {
    name:
      "seed -192906748: a turn whose opening prompt agy answered with an error ends with that error's result, " +
      "taken as the turn's own, never a new failure",
    ops: [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "exit" },
      { kind: "user" },
      { kind: "finish", end: "failed" },
      { kind: "finish", end: "cancelled" },
    ],
    flags: { ...DEFAULT_FLAGS, effort: "low" },
  },
  {
    name:
      "seed 556777673: an utterance begun in one turn, completed while another is open, is the work of the turn it " +
      "began in, so the resend after the exit is given again",
    ops: [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "user", priority: "later" },
      { kind: "exit" },
      { kind: "send_now", pick: 0 },
      { kind: "update", update: "agent_thought_chunk" },
      { kind: "finish", end: "failed" },
      { kind: "read", isCut: true },
      { kind: "exit" },
    ],
    flags: { ...DEFAULT_FLAGS },
  },
  {
    name:
      "seed -2070713338 on main: a read of a prompt by the agy that held it, even late after its turn, ends the " +
      "give-back owed for its message",
    ops: [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "user" },
      { kind: "slow_open", isSlow: true },
      { kind: "set_model", isOffered: false, pick: 0 },
      { kind: "interrupt" },
      { kind: "effort", level: "low" },
      { kind: "effort", level: "low" },
      { kind: "finish", end: "failed" },
      { kind: "read", isCut: false },
    ],
    flags: { ...DEFAULT_FLAGS, effort: "low" },
  },
  {
    name:
      "seed -302045606: a message typed mid-turn and lost with agy at a Stop, never shown to Desktop, is given to " +
      "the next agy as the turn's own and answered by it",
    ops: [
      { kind: "user" },
      { kind: "interrupt" },
      { kind: "mode", mode: "default" },
      { kind: "interrupt" },
      { kind: "drain", canInterrupt: false },
      { kind: "cancel_message", pick: 0 },
      { kind: "control", subtype: "future_desktop_control" },
      { kind: "send_now", pick: 0 },
      { kind: "ask", ask: "leave", isUnread: false },
      { kind: "user" },
      { kind: "exit" },
      { kind: "read", isCut: true },
      { kind: "user" },
      { kind: "interrupt" },
      { kind: "exit" },
    ],
    flags: { ...DEFAULT_FLAGS, effort: "low" },
  },
  {
    name:
      "seeds -1609565606, 1785339162, 2097598745, 1455943900 and -1437756767: a steered message shown to Desktop " +
      "at handover and lost with agy at a Stop, never given again, is told stopped by the turn's result",
    ops: [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "exit" },
      { kind: "user" },
      { kind: "interrupt" },
      { kind: "exit" },
    ],
    flags: { ...DEFAULT_FLAGS },
  },
  {
    name:
      "messages joined to one agy was never given run next, though no read of agy's can be seen " +
      "(seeds 563432739, 104872771 and -279785109, shrunk)",
    ops: [
      USER,
      USER,
      USER,
      USER,
      USER,
      USER,
      USER,
      { kind: "finish", end: "cancelled" },
      { kind: "finish", end: "cancelled" },
    ],
  },
  {
    name: "a message agy let go of unread with no read of its own is given to the next agy with the joined ones behind it",
    ops: [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "user" },
      { kind: "slow_open", isSlow: true },
      { kind: "set_model", isOffered: false, pick: 0 },
      { kind: "interrupt" },
      { kind: "effort", level: "low" },
      { kind: "effort", level: "low" },
      { kind: "finish", end: "failed" },
      { kind: "exit" },
    ],
    flags: { ...DEFAULT_FLAGS, effort: "low" },
  },
  {
    name:
      "seed 1770923309: an effort change waiting behind a model change when the session closes was never asked of " +
      "agy, so the close's answer says the session closed rather than give agy's refusal of an earlier one",
    ops: [
      USER,
      SLOW_OPEN,
      { kind: "ask", ask: "leave", isUnread: false },
      { kind: "effort", level: "low" },
      { kind: "effort", level: "low" },
      { kind: "exit" },
      { kind: "set_model", isOffered: false, pick: 0 },
      { kind: "effort", level: "low" },
      { kind: "close_input" },
      { kind: "advance", milliseconds: 1000 },
    ],
    flags: { ...DEFAULT_FLAGS, effort: "low" },
  },
  {
    name:
      "seed -507643213: a model change waiting behind an effort change while agy reopens, when the session closes, " +
      "is answered by the close as never answered",
    ops: [
      LATER,
      SLOW_OPEN,
      { kind: "set_model", isOffered: false, pick: 0 },
      { kind: "effort", level: "low" },
      { kind: "exit" },
      { kind: "exit" },
      { kind: "set_model", isOffered: false, pick: 0 },
      { kind: "close_input" },
      { kind: "advance", milliseconds: 1000 },
      { kind: "advance", milliseconds: 1000 },
    ],
    flags: { ...DEFAULT_FLAGS },
  },
];

const SWEEP_EXCUSED_REGRESSIONS: readonly Regression[] = [
  {
    name:
      "seed 1304813963: Send now is too late behind a message sent now that a stopped one stands behind, whose " +
      "result comes before any message sent now",
    ops: [
      USER,
      { kind: "ask", ask: "leave", isUnread: true },
      USER,
      LATER,
      USER,
      { kind: "send_now", pick: 0 },
      { kind: "deliver" },
      { kind: "interrupt" },
      { kind: "send_now", pick: 1_751_289_113 },
    ],
    flags: { ...DEFAULT_FLAGS },
  },
  {
    name: "seed 1463779024: Send now pressed after a Stop's turn was lost with agy, its steer given again with the next message",
    ops: [
      USER,
      { kind: "read", isCut: false },
      USER,
      LATER,
      { kind: "finish", end: "cancelled" },
      SLOW_OPEN,
      { kind: "exit" },
      { kind: "send_now", pick: 0 },
    ],
    flags: { model: NEON_NAME, effort: undefined },
  },
  {
    name: "seed -1638706925: Send now pressed for a message typed now after a later one typed into the same turn was lost with agy",
    ops: [
      LATER,
      { kind: "read", isCut: false },
      USER,
      { kind: "finish", end: "cancelled" },
      SLOW_OPEN,
      { kind: "exit" },
      USER,
      { kind: "send_now", pick: 0 },
    ],
    flags: { model: NEON_NAME, effort: undefined },
  },
  {
    name: "seed 385633547: a done answer closes the stale given-back turn before its Stop",
    ops: [
      USER,
      { kind: "read", isCut: false },
      SLOW_OPEN,
      USER,
      { kind: "finish", end: "cancelled" },
      USER,
      { kind: "exit" },
      { kind: "interrupt" },
    ],
    flags: { ...DEFAULT_FLAGS },
  },
  {
    name: "seed -1673605856: a cancelled turn then a slow reopen and Stop does not resend the opener",
    ops: [
      USER,
      { kind: "read", isCut: false },
      USER,
      { kind: "finish", end: "cancelled" },
      USER,
      SLOW_OPEN,
      { kind: "exit" },
      { kind: "interrupt" },
    ],
    flags: { ...DEFAULT_FLAGS },
  },
  {
    name: "seed 1463779024 shrunk: a failed prompt after a slow reopen and exit settles before the Stop",
    ops: [
      USER,
      { kind: "read", isCut: false },
      USER,
      SLOW_OPEN,
      { kind: "exit" },
      USER,
      { kind: "deliver" },
      { kind: "finish", end: "failed" },
      { kind: "exit" },
      { kind: "interrupt" },
    ],
    flags: { ...DEFAULT_FLAGS, effort: "low" },
  },
  {
    name: "seed 1463779024: a done prompt followed by exit and Stop does not resend the opener",
    ops: [
      USER,
      { kind: "read", isCut: false },
      USER,
      SLOW_OPEN,
      { kind: "exit" },
      USER,
      { kind: "deliver" },
      { kind: "finish", end: "end_turn" },
      { kind: "exit" },
      { kind: "interrupt" },
    ],
    flags: { ...DEFAULT_FLAGS, effort: "low" },
  },
  {
    name: "seed -185562242: a steered message lost with agy is not left unanswered after later exits",
    ops: [
      USER,
      { kind: "read", isCut: false },
      USER,
      { kind: "exit" },
      USER,
      { kind: "exit" },
      USER,
      { kind: "finish", end: "failed" },
      { kind: "finish", end: "cancelled" },
    ],
    flags: { ...DEFAULT_FLAGS },
  },
];

export { SWEEP_EXCUSED_REGRESSIONS, SWEEP_REGRESSIONS };
