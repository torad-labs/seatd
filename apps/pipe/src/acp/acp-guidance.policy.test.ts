import { expect, test } from "bun:test";
import { codexDeveloperInstructionsOf, desktopGuidanceOf } from "./acp-guidance.policy.ts";

/* What Codex is given as its instructions (`acp-guidance.policy.ts`). */

test("Codex gets Desktop's append and connected servers, never the replacement prompt", () => {
  const desktopGuidance = desktopGuidanceOf({
    systemPrompt: "Large Claude-only replacement system prompt",
    appendSystemPrompt: ["First Desktop note.", "  ", "Use `mcp__ccd_view__show_pane` to show diffs."],
  });
  expect(desktopGuidance).toBe("First Desktop note.\n\nUse `mcp__ccd_view__show_pane` to show diffs.");
  const instructions = codexDeveloperInstructionsOf({
    desktopGuidance,
    sdkServerNames: ["ccd_session", "ccd_view"],
  });
  expect(instructions).toContain(desktopGuidance ?? "");
  expect(instructions).toContain("ccd_session, ccd_view");
  expect(instructions).not.toContain("replacement");
  expect(codexDeveloperInstructionsOf({ desktopGuidance: undefined, sdkServerNames: [] })).toBeUndefined();
  expect(desktopGuidanceOf({ systemPrompt: "Only replacement", appendSystemPrompt: "  " })).toBeUndefined();
});
