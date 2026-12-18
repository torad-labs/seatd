import { DEFAULT_FLAGS } from "./_acp-model-config.ts";
import type { Regression } from "./_acp-session-model-regressions.ts";
import { bothWays } from "./_acp-session-read-regressions.ts";

/*
 * Sequences in which a person's message reaches `agy` joined behind another in one prompt (`takeHeldBehind`), kept
 * after the fix and run on every check. A joined message is carried by its prompt as the first one is: `agy` finishing
 * that prompt has read it, and the turn's result owes it its echo. Each holds every invariant.
 */

const JOINED_SEQUENCES: readonly Regression[] = [
  {
    name:
      "a message agy turned away, given joined behind another to the agy started after an exit, is read when that agy " +
      "finishes the prompt: its echo then is not early (seed 1652208970, shrunk)",
    ops: [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "ask", method: "session/request_permission", isIdReused: false, isUnread: true },
      { kind: "user" },
      { kind: "withdraw", pick: 0 },
      { kind: "exit", isPromptFirst: false },
    ],
    flags: { ...DEFAULT_FLAGS, effort: "low" },
  },
];

const JOINED_REGRESSIONS = bothWays(JOINED_SEQUENCES);

export { JOINED_REGRESSIONS };
