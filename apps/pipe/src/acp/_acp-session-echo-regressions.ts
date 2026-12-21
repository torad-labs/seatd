import { DEFAULT_FLAGS, UNOFFERED_MODEL } from "./_acp-model-config.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";
import type { Regression } from "./_acp-session-model-regressions.ts";

/*
 * Seeds of the session model that showed a person's steered message echoed to Desktop before `agy` read it, around an
 * `agy` that exited and the one that resumed its conversation, kept after the fix and run on every check.
 * `ECHO_REGRESSIONS` hold every invariant. In `EXCUSED_ECHO_REGRESSIONS` the one violation left is the named exception
 * for the messages a cut read of the lost `agy`'s copy is credited with (`isCreditedWithLostCopy`).
 */

const USER: ModelOp = { kind: "user" };
const READ: ModelOp = { kind: "read", isCut: false };
const CUT_READ: ModelOp = { kind: "read", isCut: true };
const EXIT: ModelOp = { kind: "exit", isPromptFirst: false };

const ECHO_REGRESSIONS: readonly Regression[] = [
  {
    name: "seed 1424672463: a tool finishing after a refused steer retries cannot echo it before its read",
    flags: { ...DEFAULT_FLAGS, effort: "low", isLostCopyRead: false, agentVariant: "queue" },
    ops: [
      USER,
      { kind: "update", update: "tool_call" },
      USER,
      USER,
      READ,
      { kind: "ask", method: "session/request_permission", isIdReused: false, isUnread: false },
      { kind: "finish", end: "end_turn" },
      { kind: "finish", end: "failed" },
      { kind: "withdraw", pick: 0 },
      { kind: "update", update: "tool_call_update" },
    ],
  },
  {
    name: "seed -1322043893: a cut read of lost user-1 does not echo the unrelated user-10",
    flags: { ...DEFAULT_FLAGS, effort: "low", isLostCopyRead: true, agentVariant: "steer_cancelled" },
    ops: [
      USER,
      { kind: "control", subtype: "future_desktop_control" },
      EXIT,
      USER,
      { kind: "slow_open", isSlow: true },
      { kind: "ask", method: "session/request_permission", isIdReused: false, isUnread: true },
      USER,
      { kind: "send_now", pick: 0 },
      READ,
      { kind: "interrupt" },
      { kind: "finish", end: "cancelled" },
      { kind: "user", priority: "later" },
      { kind: "initialize" },
      USER,
      EXIT,
      { kind: "finish", end: "end_turn" },
      CUT_READ,
    ],
  },
  {
    name: "seed 245149798: a prompt turned away before exit cannot mask the new agent's cut read",
    flags: { ...DEFAULT_FLAGS, isLostCopyRead: false, agentVariant: "queue" },
    ops: [
      USER,
      { kind: "ask", method: "session/request_permission", isIdReused: false, isUnread: true },
      { kind: "initialize" },
      { kind: "set_model", isOffered: false, pick: 0 },
      { kind: "send_now", pick: 0 },
      { kind: "cancel_message", pick: 0 },
      { kind: "set_model", isOffered: false, pick: 0 },
      USER,
      { kind: "mode", mode: "bypassPermissions" },
      USER,
      EXIT,
      CUT_READ,
      USER,
    ],
  },
  {
    name:
      "seed -1565891804: a steered message the new agy turned away while a card was open, given again once its reads " +
      "can be seen, is echoed at its read, not at the next update",
    ops: [
      USER,
      READ,
      USER,
      EXIT,
      { kind: "ask", method: "session/request_permission", isIdReused: false, isUnread: true },
      USER,
      { kind: "deliver" },
      READ,
      USER,
      { kind: "update", update: "user_message_chunk" },
    ],
    flags: { ...DEFAULT_FLAGS, isLostCopyRead: false, agentVariant: "steer_done" },
  },
];

const EXCUSED_ECHO_REGRESSIONS: readonly Regression[] = [
  {
    name:
      "seed 125667878: a cut read of the lost agy's copy does not show the new agy's reads can be seen, so a message " +
      "first steered to it after is echoed as it is given",
    ops: [{ kind: "set_model", isOffered: true, pick: 0 }, USER, READ, USER, USER, EXIT, CUT_READ, USER],
    flags: { model: UNOFFERED_MODEL, effort: "low", isLostCopyRead: true, agentVariant: "steer_done" },
  },
  {
    name:
      "seed 128960128: after a cut read of the lost agy's copy, a message steered into the next turn is echoed as it " +
      "is given",
    ops: [USER, READ, USER, USER, EXIT, { kind: "user", priority: "later" }, USER, CUT_READ],
    flags: { ...DEFAULT_FLAGS, effort: "low", isLostCopyRead: true, agentVariant: "steer_done" },
  },
];

export { ECHO_REGRESSIONS, EXCUSED_ECHO_REGRESSIONS };
