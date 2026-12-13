import { expect, test } from "bun:test";
import {
  CONTEXT_USED,
  SUMMED_CACHE_READ,
  SUMMED_INPUT,
  SUMMED_OUTPUT,
  turnAgy,
  WINDOW,
} from "./_acp-context-turn.ts";
import {
  controlLine,
  createLineStream,
  createSessionHarness,
  type FakeAgy,
  findControlReply,
  type SessionHarness,
} from "./_acp-fake.ts";
import type { FakeContextOptions } from "./_acp-fake-stores.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import {
  arrayField,
  isJsonRecord,
  numberField,
  recordField,
  stringField,
  wireObject,
} from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Behavior tests for `get_context_usage` on `seatd-pipe --acp`: the total is the context size `agy` reports, never a
 * turn's summed spend; the rows are Claude Code's, split from the conversation's measured baseline, and always add up
 * to that total and, with the buffer and free space, to the window.
 */

const COMPACT_AT = 512_000;
const FIRST_CALL_TOKENS = 18_640;
const TRUNCATED_INPUT_CHARS = 4118;
const PROMPT = "Reply with exactly: OK";
const PROMPT_TOKENS = 5;
const TOOL_BYTES = 1900;
const EMPTY_TOOL_BYTES = 39;
const TOOL_TOKENS = 1000;
const STALE_BYTES = 5000;
/** The one tool the loopback serves agy for `ccd_turn`: 1,900 bytes as served, so 1,000 tokens at 1.9 a token. */
const SERVED_TOOL = { name: "update_plan", description: "x".repeat(TOOL_BYTES - EMPTY_TOOL_BYTES) };
const RULE_TEXT = "Use Bun. ".repeat(60);
const KEPT_BASELINE = 17_000;
const SMALL_FIRST_CALL = 900;
/** The fake clock starts at 1,700,000,000,000 ms and steps 100 ms a read: a catalog folder written after the open. */
const AFTER_OPEN_MS = 1_700_000_100_000;

const FULL_CONTEXT: FakeContextOptions = {
  compactAt: COMPACT_AT,
  agyTranscriptHead: { firstCallTokens: FIRST_CALL_TOKENS, firstInputChars: TRUNCATED_INPUT_CHARS },
  agyCatalog: [
    {
      name: "ccd_turn",
      writtenAtMs: AFTER_OPEN_MS,
      // Another session's or an older build's file in the shared folder, which this agy was never served.
      tools: [
        { name: "update_plan", bytes: TOOL_BYTES },
        { name: "stale_tool", bytes: STALE_BYTES },
      ],
    },
  ],
  agyRuleFiles: [{ path: "/workspace/project/AGENTS.md", type: "Project", text: RULE_TEXT }],
};

async function contextAfterOneTurn(
  context: FakeContextOptions,
  request: JsonRecord = { subtype: "get_context_usage" },
  agy = turnAgy(),
): Promise<{
  readonly harness: SessionHarness;
  readonly agy: FakeAgy;
  readonly answer: JsonRecord | undefined;
}> {
  const harness = createSessionHarness({ argv: ["--model=claude-antigravity--gem-4-neon"], agy, ...context });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(
    controlLine("init-1", {
      subtype: "initialize",
      sdkMcpServers: ["ccd_turn"],
      sdkMcpServerManifests: wireObject([["ccd_turn", { toolsListResult: { tools: [SERVED_TOOL] } }]]),
    }),
  );
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: PROMPT } });
  await waitUntil(() => harness.emitted.some((line) => line.type === "result"));
  stdin.push(controlLine("ctx-1", request));
  stdin.push(controlLine("usage-1", { subtype: "get_usage" }));
  await waitUntil(() => findControlReply(harness.emitted, "ctx-1") !== undefined);
  stdin.end();
  await running;
  return {
    harness,
    agy,
    answer: recordField(recordField(findControlReply(harness.emitted, "ctx-1"), "response"), "response"),
  };
}

function rowsOf(answer: JsonRecord | undefined): readonly JsonRecord[] {
  return arrayField(answer, "categories").filter(isJsonRecord);
}

function tokensOf(rows: readonly JsonRecord[], kind?: string): number {
  return rows
    .filter((row) => kind === undefined || stringField(row, "kind") === kind)
    .reduce((sum, row) => sum + (numberField(row, "tokens") ?? 0), 0);
}

function rowTokens(answer: JsonRecord | undefined, id: string): number | undefined {
  return numberField(
    rowsOf(answer).find((row) => stringField(row, "id") === id),
    "tokens",
  );
}

test("after a turn whose prompt result sums several calls, the total is agy's own context size", async () => {
  const { harness, answer } = await contextAfterOneTurn({});
  const result = harness.emitted.find((line) => line.type === "result");
  expect(stringField(result, "seatd_usage_source")).toBe("acp-prompt");
  expect(numberField(result, "seatd_usage_tokens")).toBe(SUMMED_INPUT + SUMMED_OUTPUT + SUMMED_CACHE_READ);
  expect(numberField(result, "seatd_context_tokens")).toBe(CONTEXT_USED);
  expect(numberField(recordField(result, "usage"), "input_tokens")).toBe(SUMMED_INPUT);
  expect(answer?.totalTokens).toBe(CONTEXT_USED);
  expect(answer?.rawMaxTokens).toBe(WINDOW);
  const usage = recordField(
    recordField(findControlReply(harness.emitted, "usage-1"), "response"),
    "response",
  );
  const spent = Object.values(recordField(recordField(usage, "session"), "model_usage") ?? {}).find(
    isJsonRecord,
  );
  expect(numberField(spent, "inputTokens")).toBe(SUMMED_INPUT);
  expect(numberField(spent, "cacheReadInputTokens")).toBe(SUMMED_CACHE_READ);
});

const SPLIT: JsonRecord = { inputTokens: SUMMED_INPUT, outputTokens: SUMMED_OUTPUT };
const TOTAL: number = SUMMED_INPUT + SUMMED_OUTPUT;

test.each([
  ["no breakdown", { totalTokens: TOTAL }],
  ["overlapping counters", { ...SPLIT, totalTokens: TOTAL, cachedReadTokens: SUMMED_CACHE_READ }],
] as const)("the provider's prompt total is preserved with %s", async (_what, usage) => {
  const { harness } = await contextAfterOneTurn({}, undefined, turnAgy(usage));
  const result = harness.emitted.find((line) => line.type === "result");
  expect(stringField(result, "seatd_usage_source")).toBe("acp-prompt");
  expect(numberField(result, "seatd_usage_tokens")).toBe(TOTAL);
  expect(numberField(result, "seatd_context_tokens")).toBe(CONTEXT_USED);
});

test.each([
  ["missing output", { inputTokens: SUMMED_INPUT }],
  ["malformed cache writes", { ...SPLIT, cachedWriteTokens: "missing" }],
  ["negative cache reads", { ...SPLIT, cachedReadTokens: -1 }],
  ["a zero total", { ...SPLIT, totalTokens: 0 }],
  ["an unsafe total", { ...SPLIT, totalTokens: Number.MAX_SAFE_INTEGER + 1 }],
] as const)("a prompt with %s does not prove spend", async (_what, usage) => {
  const { harness } = await contextAfterOneTurn({}, undefined, turnAgy(usage));
  const result = harness.emitted.find((line) => line.type === "result");
  expect(result).not.toHaveProperty("seatd_usage_source");
  expect(result).not.toHaveProperty("seatd_usage_tokens");
  expect(numberField(result, "seatd_context_tokens")).toBe(CONTEXT_USED);
});

test("the rows split the measured baseline by estimate and add up to the total and the window", async () => {
  const baselines = new Map<string, number>();
  const { answer } = await contextAfterOneTurn({ ...FULL_CONTEXT, contextBaselines: baselines });
  const rows = rowsOf(answer);
  expect(tokensOf(rows, "used")).toBe(CONTEXT_USED);
  expect(tokensOf(rows)).toBe(WINDOW);
  expect(rowTokens(answer, "messages")).toBe(CONTEXT_USED - (FIRST_CALL_TOKENS - PROMPT_TOKENS));
  expect(rowTokens(answer, "mcp_tools")).toBe(TOOL_TOKENS);
  expect(rowTokens(answer, "autocompact_buffer")).toBe(WINDOW - COMPACT_AT);
  expect(rowTokens(answer, "free_space")).toBe(COMPACT_AT - CONTEXT_USED);
  expect(rows.find((row) => stringField(row, "id") === undefined)?.name).toBe(
    "System prompt and built-in tools",
  );
  expect(baselines.get("agy-sess-1")).toBe(FIRST_CALL_TOKENS - PROMPT_TOKENS);
  expect(arrayField(answer, "mcpTools")).toEqual([
    { name: "mcp__ccd_turn__update_plan", serverName: "ccd_turn", isLoaded: true, tokens: TOOL_TOKENS },
  ]);
  expect(arrayField(answer, "memoryFiles")).toEqual([
    expect.objectContaining({ path: "/workspace/project/AGENTS.md", type: "Project" }),
  ]);
  expect(recordField(answer, "skills")?.totalSkills).toBe(1);
  expect(answer?.isAutoCompactEnabled).toBe(true);
  expect(answer?.autoCompactThreshold).toBe(COMPACT_AT);
});

test("estimates larger than the baseline are scaled into it and the system prompt row is left out", async () => {
  const { answer } = await contextAfterOneTurn({
    ...FULL_CONTEXT,
    agyTranscriptHead: { firstCallTokens: SMALL_FIRST_CALL, firstInputChars: 0 },
  });
  const rows = rowsOf(answer);
  expect(tokensOf(rows, "used")).toBe(CONTEXT_USED);
  expect(rows.some((row) => stringField(row, "id") === undefined)).toBe(false);
  expect(
    tokensOf(
      rows.filter((row) => stringField(row, "id") !== "messages"),
      "used",
    ),
  ).toBe(SMALL_FIRST_CALL - PROMPT_TOKENS);
});

test("a conversation's kept baseline is used over the transcript head, as a resumed bridge has it", async () => {
  const baselines = new Map<string, number>([["agy-sess-1", KEPT_BASELINE]]);
  const { answer } = await contextAfterOneTurn({ ...FULL_CONTEXT, contextBaselines: baselines });
  expect(rowTokens(answer, "messages")).toBe(CONTEXT_USED - KEPT_BASELINE);
});

test("without a compaction point there is no buffer row and free space runs to the window", async () => {
  const summary = await contextAfterOneTurn({}, { subtype: "get_context_usage", detail: "summary" });
  expect(summary.answer?.isAutoCompactEnabled).toBe(false);
  expect(rowTokens(summary.answer, "autocompact_buffer")).toBeUndefined();
  expect(rowTokens(summary.answer, "free_space")).toBe(WINDOW - CONTEXT_USED);
  const refused = await contextAfterOneTurn({}, { subtype: "get_context_usage", detail: "everything" });
  expect(refused.answer).toBeUndefined();
  expect(
    stringField(recordField(findControlReply(refused.harness.emitted, "ctx-1"), "response"), "error"),
  ).toBe("get_context_usage: detail must be 'summary' or 'full'");
});

test("agy's own servers stay inside the first row: the MCP tools estimate counts the servers the session gave it", async () => {
  const { answer } = await contextAfterOneTurn({
    ...FULL_CONTEXT,
    agyCatalog: [
      ...(FULL_CONTEXT.agyCatalog ?? []),
      { name: "qown", writtenAtMs: AFTER_OPEN_MS, tools: [{ name: "recall", bytes: TOOL_BYTES }] },
    ],
    ownMcpServers: [{ name: "qown", transport: "http", isDisabled: false }],
  });
  const servers = arrayField(answer, "mcpTools")
    .filter(isJsonRecord)
    .map((tool) => stringField(tool, "serverName"));
  expect(servers).toEqual(["ccd_turn"]);
  expect(rowTokens(answer, "mcp_tools")).toBe(TOOL_TOKENS);
});

test("Claude's memory reaches agy's appended system prompt, never a transcript line, and is listed as memory", async () => {
  const law = "Truth over containment. Commit only your own files.";
  const rule = "Project rule: verify the actual behavior.";
  const rulePath = "/repo/.claude/rules/nested/verify.md";
  const { harness, agy, answer } = await contextAfterOneTurn({
    ...FULL_CONTEXT,
    claudeMemory: [
      { path: "/home/u/.claude/CLAUDE.md", type: "User", text: law },
      { path: rulePath, type: "Project", text: rule },
    ],
  });
  // A new session is briefed on the resume that follows it (`acp-open-handshake.service.ts`).
  const opened = agy.calls.find((call) => call.method === "session/resume");
  const append = stringField(
    recordField(recordField(recordField(opened?.params, "_meta"), "antigravity"), "systemPrompt"),
    "append",
  );
  expect(append).toContain(
    "Contents of /home/u/.claude/CLAUDE.md (user's private global instructions for all projects)",
  );
  expect(append).toContain(law);
  expect(append).toContain(
    `Contents of ${rulePath} (project instructions, checked into the codebase):\n\n${rule}`,
  );
  expect(JSON.stringify(harness.transcriptLines)).not.toContain(law);
  expect(JSON.stringify(harness.transcriptLines)).not.toContain(rule);
  expect(arrayField(answer, "memoryFiles")).toContainEqual(
    expect.objectContaining({ path: rulePath, type: "Project" }),
  );
  expect(JSON.stringify(harness.emitted.filter((line) => line.type !== "control_response"))).not.toContain(
    law,
  );
  expect(arrayField(answer, "memoryFiles")).toContainEqual(
    expect.objectContaining({ path: "/home/u/.claude/CLAUDE.md", type: "User" }),
  );
});
