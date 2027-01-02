import { expect, test } from "bun:test";
import { agyRosterOf, pickerRosterOf } from "./agy-roster.policy.ts";

/* Protects that a session finds the model Desktop picked, and its efforts, in what `agy models` prints (agy 1.6.2). */

test("each model is listed once with its efforts, and Desktop's picker is given none of Desktop's own Claude models", () => {
  const listed = [
    "Fetching available models...",
    "gemini-4-neon-high\tGemini Neon (High)",
    "gemini-4-neon-xhigh\tGemini Neon (XHigh)",
    "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
    "gemini-pro-orchestrator\tOrchestrator (Carbon)",
    "claude-opus-5-5-low\tClaude Opus 5.5 (Low)",
    "",
  ].join("\n");
  const roster = agyRosterOf(listed);
  expect(roster.models.at(-1)).toMatchObject({ id: "claude-opus-5-5", efforts: ["low"] });
  expect(pickerRosterOf(roster).models).toEqual([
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
