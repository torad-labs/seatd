import { DEFAULT_FLAGS } from "./_acp-model-config.ts";
import { END_TURN, EXIT, LATER, SEND_NOW, SLOW_OPEN, USER } from "./_acp-session-model-ops.ts";
import type { Regression } from "./_acp-session-model-regressions.ts";

/*
 * Send now answered `applied` on a message still to be decided, then passed by one that waited behind it. In each, the
 * message Send now moved goes ahead of those waiting before it, which an exception excuses; nothing else may break
 * an invariant. Run on every check.
 */

const PASSED_SEND_NOW_REGRESSIONS: readonly Regression[] = [
  {
    name: "no message goes ahead of the one Send now moved during a turn agy began itself, as the mode both wait for is in",
    // Seed -1421520910.
    ops: [
      { kind: "mode", mode: "default" },
      USER,
      SLOW_OPEN,
      END_TURN,
      { kind: "control_again", pick: 0 },
      USER,
      { kind: "interrupt" },
      USER,
      USER,
      LATER,
      SEND_NOW,
      { kind: "update", update: "agent_message_chunk" },
    ],
    flags: { ...DEFAULT_FLAGS, effort: "low" },
  },
  {
    name: "Send now behind a message whose withdrawal came too late, and a change sent after it, is answered too_late, rightly",
    // Seed -1956652579.
    ops: [
      SLOW_OPEN,
      LATER,
      USER,
      SEND_NOW,
      { kind: "cancel_message", pick: 0 },
      { kind: "set_model", isOffered: false, pick: 0 },
      LATER,
      END_TURN,
      SEND_NOW,
    ],
    flags: { ...DEFAULT_FLAGS, effort: "low" },
  },
  {
    name: "Send now goes ahead of a message given back twice, and of a steer the agy lost with it was never given",
    // Seed -696674460.
    ops: [USER, { kind: "read", isCut: true }, USER, EXIT, SLOW_OPEN, USER, EXIT, LATER, SEND_NOW],
  },
  {
    name: "Send now goes ahead of a message agy was never given, on another it was never given, as agy is opened again",
    // Seed -1453644164.
    ops: [USER, USER, USER, USER, USER, SLOW_OPEN, EXIT, SEND_NOW],
    flags: { ...DEFAULT_FLAGS, effort: "low" },
  },
  {
    name: "Send now goes ahead of a message still waiting, in a turn stopped before agy was given it",
    // Seed 811029641.
    ops: [USER, LATER, USER, LATER, END_TURN, USER, SEND_NOW, EXIT, { kind: "finish", end: "cancelled" }],
  },
  {
    name: "Send now goes ahead of a message let go of unread as agy is opened again, a mode change and a later one waiting",
    // Seed -389343919.
    ops: [
      USER,
      SLOW_OPEN,
      { kind: "read", isCut: false },
      USER,
      { kind: "finish", end: "cancelled" },
      EXIT,
      { kind: "mode", mode: "default" },
      LATER,
      USER,
      SEND_NOW,
    ],
  },
  {
    // The message taken gave way to the first one sent now, and the stop it owed the second was lost as that turn began.
    name: "a second Send now stops the message taken before it, though that message gave way to the first and waited again",
    // Seed 1274849984, from the sweep before 0.5.1.
    ops: [
      SLOW_OPEN,
      LATER,
      USER,
      { kind: "control", subtype: "set_permission_mode" },
      SEND_NOW,
      USER,
      SEND_NOW,
    ],
    flags: { ...DEFAULT_FLAGS, effort: "low" },
  },
];

export { PASSED_SEND_NOW_REGRESSIONS };
