import { expect, test } from "bun:test";
import { agyRosterOf } from "./agy-roster.policy.ts";

/* Protects that a session finds the model Desktop picked, and its efforts, in what `agy models` prints (agy 1.6.2). */

test("each model is listed once with its efforts, and Desktop's own Claude models are not", () => {
  const listed = [
    "Fetching available models...",
    "gemini-4-neon-high\tGemini Neon (High)",
    "gemini-4-neon-xhigh\tGemini Neon (XHigh)",
    "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
    "gemini-pro-orchestrator\tOrchestrator (Carbon)",
    "claude-opus-5-5-low\tClaude Opus 5.5 (Low)",
    "",
  ].join("\n");
  expect(agyRosterOf(listed).models).toEqual([
    { id: "gemini-4-neon", label: "Gemini Neon", efforts: ["high", "xhigh"], defaultEffort: undefined },
    {
      id: "gemini-pro-orchestrator-neon",
      label: "Orchestrator (Neon)",
      efforts: [],
      defaultEffort: undefined,
    },
    { id: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)", efforts: [], defaultEffort: undefined },
  ]);
});
