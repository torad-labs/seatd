import type { JsonRecord, JsonValue, TurnUsage } from "./acp.types.ts";
import { isAlwaysLoaded } from "./acp-brief.policy.ts";
import type { AgyTranscriptHead, ContextMcpTool, ContextUsageInput } from "./acp-context.types.ts";
import { controlOk } from "./acp-control-frames.policy.ts";
import { arrayField, isJsonRecord, stringField, wireObject } from "./acp-json.policy.ts";

/*
 * Desktop's `get_context_usage` answer for `seatd-pipe --agy`, in Claude Code 2.1.331's shape: the context `agy`
 * reports, split into Claude Code's rows. `agy` reports its context size and the first model call's tokens, never a
 * split of them, so the MCP tools, memory files and skills rows are estimates from what was really sent, and every row
 * still adds up to the size `agy` reports.
 */

/*
 * Estimates, each measured on agy 1.5.15 (November 24, 2026) as the difference in a conversation's first-call tokens:
 * 50 tool declarations (17,569 bytes in agy's catalog) cost 9,408 tokens; a 12,000-character `AGENTS.md` 2,228; a
 * 12,000-character `systemPrompt.append` 2,531; five skills with 800-character descriptions 987 (only the name and
 * description of a skill are loaded).
 */
const MCP_TOOL_BYTES_PER_TOKEN_ESTIMATE = 1.9;
const RULE_FILE_CHARS_PER_TOKEN_ESTIMATE = 5.4;
const PROMPT_CHARS_PER_TOKEN_ESTIMATE = 4.7;
const SKILL_CHARS_PER_TOKEN_ESTIMATE = 4.2;
const PERCENT_SCALE = 100;
const SKILL_SOURCE = "agy";
const NO_BASELINE_ROW = "System prompt, built-in tools and messages";

interface Row {
  readonly id: string | undefined;
  readonly name: string;
  readonly tokens: number;
  readonly color: string;
  readonly kind: "used" | "buffer" | "free";
}

interface Estimate {
  readonly row: "mcp" | "memory" | "skills";
  readonly entry: JsonRecord;
  readonly raw: number;
}

/** What one model call held: its input, cached or not, and its output. */
function contextSizeOf(usage: TurnUsage): number {
  return usage.inputTokens + usage.cacheReadInputTokens + usage.cacheCreationInputTokens + usage.outputTokens;
}

/**
 * The tools of a server's `tools/list` result that are in `agy`'s context, each sized as given: those the session's
 * brief writes out, which Desktop marks as always loaded (`acp-brief.policy.ts`).
 */
function briefedToolsOf(
  serverName: string,
  toolsListResult: JsonRecord | undefined,
): readonly ContextMcpTool[] {
  return arrayField(toolsListResult, "tools")
    .filter(isJsonRecord)
    .filter(isAlwaysLoaded)
    .map((tool) => ({
      serverName,
      name: stringField(tool, "name") ?? "",
      bytes: JSON.stringify(tool).length,
    }));
}

/** What `agy` sent before any message: the first call, less the first prompt at the append's measured rate. */
function contextBaselineOf(head: AgyTranscriptHead, promptChars: number): number {
  return Math.max(0, head.firstCallTokens - Math.round(promptChars / PROMPT_CHARS_PER_TOKEN_ESTIMATE));
}

/** What a skill's name and description, all of it that is loaded, take of the context. */
function skillTokensOf(skill: { readonly name: string; readonly description: string }): number {
  return Math.round((skill.name.length + skill.description.length) / SKILL_CHARS_PER_TOKEN_ESTIMATE);
}

function estimatesOf(input: ContextUsageInput): readonly Estimate[] {
  const estimates: Estimate[] = [];
  for (const tool of input.mcpTools) {
    estimates.push({
      row: "mcp",
      entry: { name: `mcp__${tool.serverName}__${tool.name}`, serverName: tool.serverName, isLoaded: true },
      raw: tool.bytes / MCP_TOOL_BYTES_PER_TOKEN_ESTIMATE,
    });
  }
  for (const file of input.ruleFiles) {
    estimates.push({
      row: "memory",
      entry: { path: file.path, type: file.type },
      raw: file.text.length / RULE_FILE_CHARS_PER_TOKEN_ESTIMATE,
    });
  }
  for (const file of input.appendedFiles) {
    estimates.push({
      row: "memory",
      entry: { path: file.path, type: file.type },
      raw: file.text.length / PROMPT_CHARS_PER_TOKEN_ESTIMATE,
    });
  }
  for (const skill of input.skills) {
    estimates.push({
      row: "skills",
      entry: { name: skill.name, source: SKILL_SOURCE },
      raw: (skill.name.length + skill.description.length) / SKILL_CHARS_PER_TOKEN_ESTIMATE,
    });
  }
  return estimates;
}

/** Whole tokens for each estimate: as estimated when they fit `budget`, else scaled down to sum to it exactly. */
function fittedTokensOf(estimates: readonly Estimate[], budget: number): readonly number[] {
  const rounded = estimates.map((estimate) => Math.round(estimate.raw));
  if (rounded.reduce((sum, value) => sum + value, 0) <= budget) {
    return rounded;
  }
  const rawSum = estimates.reduce((sum, estimate) => sum + estimate.raw, 0);
  const scaled = estimates.map((estimate) => (estimate.raw * budget) / rawSum);
  const tokens = scaled.map((value) => Math.floor(value));
  const left = budget - tokens.reduce((sum, value) => sum + value, 0);
  const byRemainder = scaled
    .map((value, index) => ({ index, remainder: value - Math.floor(value) }))
    .sort((a, b) => b.remainder - a.remainder);
  for (const { index } of byRemainder.slice(0, left)) {
    tokens[index] = (tokens[index] ?? 0) + 1;
  }
  return tokens;
}

function sumOfRow(estimates: readonly Estimate[], tokens: readonly number[], row: Estimate["row"]): number {
  return estimates.reduce((sum, estimate, index) => {
    if (estimate.row !== row) {
      return sum;
    }
    return sum + (tokens[index] ?? 0);
  }, 0);
}

function entriesOfRow(
  estimates: readonly Estimate[],
  tokens: readonly number[],
  row: Estimate["row"],
): JsonRecord[] {
  const entries: JsonRecord[] = [];
  estimates.forEach((estimate, index) => {
    if (estimate.row === row) {
      entries.push({ ...estimate.entry, tokens: tokens[index] ?? 0 });
    }
  });
  return entries;
}

/** The used rows: what `agy` sent before any message, split by the estimates, then the messages. */
function usedRowsOf(
  input: ContextUsageInput,
  used: number,
  fitted: { readonly estimates: readonly Estimate[]; readonly tokens: readonly number[] },
): readonly Row[] {
  const { estimates, tokens } = fitted;
  const estimated = tokens.reduce((sum, value) => sum + value, 0);
  const rows: Row[] = [];
  if (input.baseline === undefined) {
    rows.push({
      id: undefined,
      name: NO_BASELINE_ROW,
      tokens: used - estimated,
      color: "promptBorder",
      kind: "used",
    });
  } else {
    const baseline = Math.min(input.baseline, used);
    rows.push({
      id: undefined,
      name: "System prompt and built-in tools",
      tokens: baseline - estimated,
      color: "promptBorder",
      kind: "used",
    });
  }
  rows.push(
    {
      id: "mcp_tools",
      name: "MCP tools",
      tokens: sumOfRow(estimates, tokens, "mcp"),
      color: "cyan_FOR_SUBAGENTS_ONLY",
      kind: "used",
    },
    {
      id: "memory_files",
      name: "Memory files",
      tokens: sumOfRow(estimates, tokens, "memory"),
      color: "claude",
      kind: "used",
    },
    {
      id: "skills",
      name: "Skills",
      tokens: sumOfRow(estimates, tokens, "skills"),
      color: "warning",
      kind: "used",
    },
  );
  if (input.baseline !== undefined) {
    const messages = used - Math.min(input.baseline, used);
    rows.push({
      id: "messages",
      name: "Messages",
      tokens: messages,
      color: "purple_FOR_SUBAGENTS_ONLY",
      kind: "used",
    });
  }
  return rows;
}

/** The compaction point, if it lies inside the window: one at or past it (a smaller model inside agy) is none. */
function compactAtOf(input: ContextUsageInput, window: number): number | undefined {
  if (input.compactAt === undefined || input.compactAt >= window) {
    return undefined;
  }
  return input.compactAt;
}

/**
 * The autocompact buffer past the compaction point, less what the context already holds past it, and the free space
 * before it (or before the window), so the rows never add up to more than the window.
 */
function spareRowsOf(input: ContextUsageInput, used: number): readonly Row[] {
  const window = Math.max(0, Math.round(input.window));
  const compactAt = compactAtOf(input, window);
  let limit = window;
  const rows: Row[] = [];
  if (compactAt !== undefined) {
    limit = compactAt;
    rows.push({
      id: "autocompact_buffer",
      name: "Autocompact buffer",
      tokens: Math.max(0, window - Math.max(limit, used)),
      color: "inactive",
      kind: "buffer",
    });
  }
  rows.push({
    id: "free_space",
    name: "Free space",
    tokens: Math.max(0, limit - used),
    color: "promptBorder",
    kind: "free",
  });
  return rows;
}

function categoryOf(row: Row): JsonRecord {
  return wireObject([
    ["id", row.id],
    ["name", row.name],
    ["tokens", row.tokens],
    ["color", row.color],
    ["kind", row.kind],
  ]);
}

function percentageOf(used: number, window: number): number {
  if (window <= 0) {
    return 0;
  }
  return Math.min(PERCENT_SCALE, Math.round((used / window) * PERCENT_SCALE));
}

/** Answers `get_context_usage` (`detail` "full" or "summary", which Claude Code answers in the same shape). */
function contextUsageResponse(requestId: string, input: ContextUsageInput): JsonRecord {
  const used = Math.max(0, Math.round(input.contextUsed ?? 0));
  const estimates = estimatesOf(input);
  const tokens = fittedTokensOf(estimates, Math.min(input.baseline ?? used, used));
  const rows = [...usedRowsOf(input, used, { estimates, tokens }), ...spareRowsOf(input, used)];
  const window = Math.max(0, Math.round(input.window));
  const skillFrontmatter = entriesOfRow(estimates, tokens, "skills");
  const compactAt = compactAtOf(input, window);
  const compaction: Record<string, JsonValue> = {
    isAutoCompactEnabled: compactAt !== undefined,
    autocompactSource: "model-default",
  };
  if (compactAt !== undefined) {
    compaction.autoCompactThreshold = compactAt;
  }
  return controlOk(requestId, {
    ...compaction,
    ...wireObject([
      ["categories", rows.filter((row) => row.tokens > 0 || row.kind === "free").map(categoryOf)],
      ["totalTokens", used],
      ["maxTokens", window],
      ["rawMaxTokens", window],
      ["percentage", percentageOf(used, window)],
      ["model", input.model],
      ["gridRows", []],
      ["agents", []],
      ["mcpTools", entriesOfRow(estimates, tokens, "mcp")],
      ["memoryFiles", entriesOfRow(estimates, tokens, "memory")],
      [
        "skills",
        {
          totalSkills: input.skills.length,
          includedSkills: input.skills.length,
          tokens: sumOfRow(estimates, tokens, "skills"),
          skillFrontmatter,
        },
      ],
      ["apiUsage", null],
    ]),
  });
}

export { briefedToolsOf, contextBaselineOf, contextSizeOf, contextUsageResponse, skillTokensOf };
