import { expect, test } from "bun:test";
import type { SdkMcpManifest } from "./acp.types.ts";
import {
  agySystemPromptAppendOf,
  antigravitySystemPromptMetaOf,
  codexDeveloperInstructionsOf,
  desktopGuidanceOf,
  supportsNativeSystemPromptAppend,
  withMcpServerInstructions,
} from "./acp-guidance.policy.ts";

/*
 * Unit tests for `acp-guidance.policy.ts`: Desktop `systemPrompt` / `appendSystemPrompt` parsing for Codex, native
 * `agy acp` systemPrompt.append capability detection, CCD-to-`call_mcp_tool` guidance synthesis built from the
 * bridge's own text and the user's memory alone, Codex `developerInstructions` enrichment, and MCP `initialize`
 * instructions synthesis.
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

test("explains call_mcp_tool mapping for connected Desktop servers", () => {
  const manifests = new Map<string, SdkMcpManifest>([
    [
      "ccd_view",
      {
        initializeResult: { protocolVersion: "2025-11-25" },
        toolsListResult: { tools: [{ name: "show_pane" }, { name: "close_pane" }] },
      },
    ],
  ]);
  const appended = agySystemPromptAppendOf({ sdkServerNames: ["ccd_view", "scheduled-tasks"], manifests });
  const reordered = agySystemPromptAppendOf({ sdkServerNames: ["scheduled-tasks", "ccd_view"], manifests });
  expect(reordered).toBe(appended);
  expect(appended).toContain('ServerName: "<server>"');
  expect(appended).toContain("`ccd_view`: show_pane, close_pane");
  expect(appended).toContain("prefer over local `schedule`");
  expect(appended).not.toContain("`ccd_pr`:");
});

test("agy's append holds the bridge's MCP guide and the user's memory, and no Desktop session guidance", () => {
  const memory = "## Claude Memory Files\n\nContents of /home/u/.claude/CLAUDE.md:\n\nMemory law zeta-41.";
  const appended = agySystemPromptAppendOf({ sdkServerNames: ["ccd_turn"], memory }) ?? "";
  expect(appended).toContain("## Claude Desktop MCP Tools");
  expect(appended).toContain("Memory law zeta-41.");
  expect(appended).not.toContain("## Claude Desktop Session Guidance");
  expect(agySystemPromptAppendOf({ sdkServerNames: [], memory })).toBe(memory);
  expect(agySystemPromptAppendOf({ sdkServerNames: [] })).toBeUndefined();
});

test("a session with Desktop's PR server is told to offer Auto-fix on a PR it opens, and how the app then wakes it", () => {
  // Desktop's own prompt never reaches `agy`, so this guide is all a session learns of the app's CI monitor: without
  // it a session binds its PR and never offers the monitor that would wake it when the PR's checks fail.
  const appended = agySystemPromptAppendOf({ sdkServerNames: ["ccd_pr"] }) ?? "";
  const { instructions } = withMcpServerInstructions("ccd_pr", { protocolVersion: "2025-11-25" });
  for (const guidance of [appended, instructions]) {
    expect(guidance).toContain("offer the person Auto-fix");
    expect(guidance).toContain("`set_monitor`");
    expect(guidance).toContain("`<ci-monitor-event>`");
    expect(guidance).toContain("Never enable auto-merge unasked");
  }
});

test("keeps invoke_subagent in built-in tools and never tells agy to prefer start_session over it", () => {
  const withoutSession = agySystemPromptAppendOf({ sdkServerNames: ["ccd_turn"] }) ?? "";
  expect(withoutSession).toContain("`invoke_subagent`");
  expect(withoutSession).not.toContain("start_session");
  expect(withoutSession).not.toContain("prefer attached Desktop sessions");

  const withSession = agySystemPromptAppendOf({ sdkServerNames: ["ccd_session"] }) ?? "";
  expect(withSession).toContain("`invoke_subagent`");
  expect(withSession).not.toContain("prefer attached Desktop sessions");
});

test.each([
  ["ccd_session", "start_session"],
  ["ccd_session_mgmt", "set_session_model"],
] as const)(
  "the Gemini prompt tells %s callers where to resolve the model before calling %s",
  (server, tool) => {
    const append = agySystemPromptAppendOf({ sdkServerNames: [server] });
    expect(append).toContain(`<appDataDir>/mcp/${server}/instructions.md`);
    expect(append).toContain("Live Gateway Model IDs");
    expect(append).toContain(`\`${tool}\``);
    expect(append).toContain("verbatim");
    expect(append).toContain("If the list is absent, use a confirmed ID");
  },
);

test("builds Codex developer instructions with Desktop guidance and connected servers", () => {
  const instructions = codexDeveloperInstructionsOf({
    desktopGuidance: "Be direct.",
    sdkServerNames: ["ccd_session", "ccd_view"],
  });
  expect(instructions).toContain("Be direct.");
  expect(instructions).toContain("ccd_session, ccd_view");
  expect(codexDeveloperInstructionsOf({ desktopGuidance: undefined, sdkServerNames: [] })).toBeUndefined();
});

test("withMcpServerInstructions synthesizes instructions when missing and preserves existing text", () => {
  const enriched = withMcpServerInstructions("ccd_turn", { protocolVersion: "2025-11-25" });
  expect(enriched.instructions).toContain("update_plan");
  expect(enriched.instructions).toContain("wrap_up");

  const custom = withMcpServerInstructions(
    "custom_desktop_tool",
    { protocolVersion: "2025-11-25" },
    { tools: [{ name: "ping" }] },
  );
  expect(custom.instructions).toContain("custom_desktop_tool");
  expect(custom.instructions).toContain("ping");

  const preserved = withMcpServerInstructions("ccd_turn", {
    protocolVersion: "2025-11-25",
    instructions: "Keep Desktop's own instructions verbatim.",
  });
  expect(preserved.instructions).toBe("Keep Desktop's own instructions verbatim.");
});
