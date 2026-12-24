import { DEFAULT_FLAGS } from "./_acp-model-config.ts";
import type { Regression } from "./_acp-session-model-regressions.ts";

/*
 * Sequences in which a person's message reaches `agy` joined behind another in one prompt (`takeHeldBehind`), kept
 * after the fix and run on every check. A joined message is carried by its prompt as the first one is: `agy` finishing
 * that prompt has read it, and the turn's result owes it its echo. Each holds every invariant.
 */

const JOINED_REGRESSIONS: readonly Regression[] = [
  {
    name:
      "a message lost with an agy, given joined behind another to the agy started after an exit, is read when that agy " +
      "finishes the prompt: its echo then is not early (seed 1652208970, shrunk)",
    ops: [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "ask", ask: "leave", isUnread: true },
      { kind: "user" },
      { kind: "withdraw", pick: 0 },
      { kind: "exit" },
    ],
    flags: { ...DEFAULT_FLAGS, effort: "low" },
  },
];

export { JOINED_REGRESSIONS };
