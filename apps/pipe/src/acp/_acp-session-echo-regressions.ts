import { DEFAULT_FLAGS } from "./_acp-model-config.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";
import type { Regression } from "./_acp-session-model-regressions.ts";

/*
 * Seeds of the session model that showed a person's steered message echoed to Desktop before `agy` read it, around an
 * `agy` that exited and the one that resumed its conversation, kept after the fix and run on every check. Each
 * holds every invariant.
 */

const USER: ModelOp = { kind: "user" };
const READ: ModelOp = { kind: "read", isCut: false };
const CUT_READ: ModelOp = { kind: "read", isCut: true };
const EXIT: ModelOp = { kind: "exit" };

const ECHO_REGRESSIONS: readonly Regression[] = [
  {
    name: "seed 1424672463: a tool finishing after a refused steer retries cannot echo it before its read",
    flags: { ...DEFAULT_FLAGS, effort: "low" },
    ops: [
      USER,
      { kind: "update", update: "tool_call" },
      USER,
      USER,
      READ,
      { kind: "ask", ask: "leave", isUnread: false },
      { kind: "finish", end: "end_turn" },
      { kind: "finish", end: "failed" },
      { kind: "withdraw", pick: 0 },
      { kind: "update", update: "tool_call_update" },
    ],
  },
  {
    name: "seed -1322043893: a cut read of lost user-1 does not echo the unrelated user-10",
    flags: { ...DEFAULT_FLAGS, effort: "low" },
    ops: [
      USER,
      { kind: "control", subtype: "future_desktop_control" },
      EXIT,
      USER,
      { kind: "slow_open", isSlow: true },
      { kind: "ask", ask: "leave", isUnread: true },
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
];

export { ECHO_REGRESSIONS };
