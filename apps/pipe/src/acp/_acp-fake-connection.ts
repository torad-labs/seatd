import type { AgyRoster } from "./acp.types.ts";

/* A session's `agy` that is only what the session asks of it and what it is told, for tests of the session. */

const EFFORTS = ["low", "medium", "high"] as const;
const ROSTER: AgyRoster = {
  contextWindow: 1_048_576,
  models: [
    { id: "gemini-4-neon", label: "Gemini 4 Neon", efforts: EFFORTS, defaultEffort: "medium" },
    { id: "gemini-4-argon", label: "Gemini 4 Argon", efforts: EFFORTS, defaultEffort: "medium" },
  ],
};

export { ROSTER };
