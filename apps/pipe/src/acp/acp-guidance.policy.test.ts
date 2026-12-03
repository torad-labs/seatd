import { expect, test } from "bun:test";
import {
  antigravitySystemPromptMetaOf,
  codexDeveloperInstructionsOf,
  desktopGuidanceOf,
  supportsNativeSystemPromptAppend,
} from "./acp-guidance.policy.ts";

/*
 * Unit tests for `acp-guidance.policy.ts`: Desktop `appendSystemPrompt` parsing for Codex, native `agy acp`
 * systemPrompt.append capability detection, and Codex `developerInstructions` enrichment.
 */

test("desktopGuidanceOf reads string and string[] appendSystemPrompt and ignores replacement systemPrompt", () => {
  expect(
    desktopGuidanceOf({
      systemPrompt: "Large Claude-only replacement system prompt",
      appendSystemPrompt: ["First Desktop note.", "  ", "Use `mcp__ccd_view__show_pane` to show diffs."],
    }),
  ).toBe("First Desktop note.\n\nUse `mcp__ccd_view__show_pane` to show diffs.");
  expect(desktopGuidanceOf({ systemPrompt: "Only replacement", appendSystemPrompt: "  " })).toBeUndefined();
});

test("detects native _meta.antigravity.systemPrompt.append capability and formats _meta payload", () => {
  expect(
    supportsNativeSystemPromptAppend({
      agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
    }),
  ).toBe(true);
  expect(supportsNativeSystemPromptAppend({ agentCapabilities: {} })).toBe(false);
  expect(antigravitySystemPromptMetaOf("Append me")).toEqual({
    antigravity: { systemPrompt: { append: "Append me" } },
  });
  expect(antigravitySystemPromptMetaOf("   ")).toBeUndefined();
});

test("builds Codex developer instructions with Desktop guidance and connected servers", () => {
  const instructions = codexDeveloperInstructionsOf({
    desktopGuidance: "Be direct.",
    sdkServerNames: ["ccd_session", "ccd_view"],
  });
  expect(instructions).toContain("Be direct.");
  expect(instructions).toContain("ccd_session, ccd_view");
  expect(codexDeveloperInstructionsOf({ desktopGuidance: undefined, sdkServerNames: [] })).toBeUndefined();
});
