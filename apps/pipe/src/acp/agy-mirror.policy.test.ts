import { expect, test } from "bun:test";
import type { JsonRecord, JsonValue } from "./acp.types.ts";
import { isJsonRecord, stringField, wireObject } from "./acp-json.policy.ts";
import { mirrorAgyChunkToClaudeLines } from "./agy-mirror.policy.ts";
import {
  cwdFromWorkspaceUris,
  desktopModelFromAgyStep,
  lastTimestampOfTranscript,
  stripAgyUserRequest,
} from "./agy-mirror-metadata.policy.ts";

const EXPECTED_TRANSLATED_LINES = 4;
const USER_TAG = "USER_REQUEST";
const META_TAG = "ADDITIONAL_METADATA";
const CHECKPOINT_INPUT_TOKENS = 20_309;
const CHECKPOINT_CACHED_TOKENS = 500_276;
const MIRRORED_COMPACTION_LINES = 4;
const OWNER = {
  sessionId: "conv-123",
  cwd: "/workspace/seatd",
  version: "2.1.330",
  entrypoint: "agy-cli",
} as const;

function wrapUser(body: string, extra?: string): string {
  const base = `<${USER_TAG}>\n${body}\n</${USER_TAG}>`;
  if (extra === undefined) {
    return base;
  }
  return `${base}\n<${META_TAG}>\n${extra}\n</${META_TAG}>`;
}

function stepLine(entries: readonly (readonly [string, JsonValue | undefined])[]): string {
  return JSON.stringify(wireObject(entries));
}

function parseLine(raw: string | undefined): JsonRecord {
  const parsed: unknown = JSON.parse(raw ?? "{}");
  if (isJsonRecord(parsed)) {
    return parsed;
  }
  return {};
}

test("extracts local cwd from workspace_uris and strips USER_REQUEST metadata wrappers", () => {
  expect(cwdFromWorkspaceUris('["file:///home/user/My%20Repo"]')).toBe("/home/user/My Repo");
  expect(cwdFromWorkspaceUris("[]")).toBeUndefined();
  expect(stripAgyUserRequest(wrapUser("Fix the bug", "Time: now"))).toBe("Fix the bug");
  expect(desktopModelFromAgyStep("gemini-4-neon-xhigh")).toBe("claude-antigravity--gem-4-neon");
});

function sampleTurnChunk(): string {
  const records: readonly (readonly (readonly [string, JsonValue | undefined])[])[] = [
    [
      ["source", "USER_EXPLICIT"],
      ["type", "USER_INPUT"],
      ["created_at", "2026-11-22T20:00:00Z"],
      ["content", wrapUser("Check git status")],
    ],
    [
      ["source", "SYSTEM"],
      ["type", "SYSTEM_MESSAGE"],
      ["created_at", "2026-11-22T20:00:01Z"],
      ["content", "Reminder: work efficiently"],
    ],
    [
      ["source", "MODEL"],
      ["type", "PLANNER_RESPONSE"],
      ["created_at", "2026-11-22T20:00:02Z"],
      ["model", "gemini-4-neon-xhigh"],
      ["thinking", "Checking repo status."],
      ["tool_calls", [{ name: "run_command", args: wireObject([["CommandLine", '"git status"']]) }]],
    ],
    [
      ["source", "MODEL"],
      ["type", "GENERIC"],
      ["status", "DONE"],
      ["created_at", "2026-11-22T20:00:03Z"],
      ["content", "On branch dev"],
    ],
    [
      ["source", "MODEL"],
      ["type", "PLANNER_RESPONSE"],
      ["created_at", "2026-11-22T20:00:04Z"],
      ["model", "gemini-4-neon-xhigh"],
      ["content", "Working tree is clean."],
    ],
  ];
  return records.map((entries, index) => stepLine([["step_index", index], ...entries])).join("\n");
}

test("translates USER_INPUT, PLANNER_RESPONSE (thinking + text + tool_calls), and GENERIC results into chained Claude JSONL", () => {
  let seq = 0;
  const out = mirrorAgyChunkToClaudeLines(sampleTurnChunk(), {
    owner: OWNER,
    initialParentUuid: null,
    minStepTimestampMs: undefined,
    initialPendingToolIds: [],
    mcpServerNames: [],
    uuid: () => {
      seq += 1;
      return `u-${seq}`;
    },
  });
  expect(out.lines).toHaveLength(EXPECTED_TRANSLATED_LINES);
  const [first, second, third, fourth] = out.lines.map(parseLine);
  expect(first).toMatchObject({ parentUuid: null, type: "user", message: { content: "Check git status" } });
  expect(second).toMatchObject({ parentUuid: stringField(first, "uuid"), type: "assistant" });
  expect(JSON.stringify(second)).toContain('"name":"Bash"');
  expect(JSON.stringify(second)).toContain('"command":"git status"');
  expect(third).toMatchObject({ parentUuid: stringField(second, "uuid"), type: "user" });
  expect(JSON.stringify(third)).toContain('"type":"tool_result"');
  expect(fourth).toMatchObject({ parentUuid: stringField(third, "uuid"), type: "assistant" });
  expect(out.pendingToolIds).toEqual([]);
  expect(lastTimestampOfTranscript(out.lines.join("\n"))).toBe(Date.parse("2026-11-22T20:00:04Z"));
});

/** Whether the mirrored result of a command is an error, its step recorded as done with `exitCode` and `content`. */
function isMirroredCommandError(exitCode: number, content: string): boolean {
  let seq = 0;
  const command = [
    stepLine([
      ["source", "MODEL"],
      ["type", "PLANNER_RESPONSE"],
      ["created_at", "2026-12-28T20:00:00Z"],
      ["tool_calls", [{ name: "run_command", args: wireObject([["CommandLine", '"ls /none"']]) }]],
    ]),
    stepLine([
      ["source", "MODEL"],
      ["type", "GENERIC"],
      ["status", "DONE"],
      ["exit_code", exitCode],
      ["created_at", "2026-12-28T20:00:01Z"],
      ["content", content],
    ]),
  ].join("\n");
  const mirrored = mirrorAgyChunkToClaudeLines(command, {
    owner: OWNER,
    initialParentUuid: null,
    minStepTimestampMs: undefined,
    initialPendingToolIds: [],
    mcpServerNames: [],
    uuid: () => {
      seq += 1;
      return `c-${seq}`;
    },
  });
  return JSON.stringify(parseLine(mirrored.lines.at(-1))).includes('"is_error":true');
}

test("resets pendingToolIds on new USER_INPUT, preserves error details on ERROR steps, and marks a command an error by its recorded exit code", () => {
  let seq = 0;
  const chunk = [
    stepLine([
      ["source", "MODEL"],
      ["type", "PLANNER_RESPONSE"],
      ["created_at", "2026-11-22T20:00:00Z"],
      ["tool_calls", [{ name: "read_file", args: wireObject([["Path", '"/a"']]) }]],
    ]),
    stepLine([
      ["source", "USER_EXPLICIT"],
      ["type", "USER_INPUT"],
      ["created_at", "2026-11-22T20:01:00Z"],
      ["content", wrapUser("Next turn")],
    ]),
    stepLine([
      ["source", "MODEL"],
      ["type", "PLANNER_RESPONSE"],
      ["created_at", "2026-11-22T20:01:01Z"],
      ["tool_calls", [{ name: "run_command", args: wireObject([["CommandLine", '"false"']]) }]],
    ]),
    stepLine([
      ["source", "MODEL"],
      ["type", "GENERIC"],
      ["status", "ERROR"],
      ["created_at", "2026-11-22T20:01:02Z"],
      ["content", ""],
      ["error", "exit status 1"],
    ]),
  ].join("\n");
  const out = mirrorAgyChunkToClaudeLines(chunk, {
    owner: OWNER,
    initialParentUuid: null,
    minStepTimestampMs: undefined,
    initialPendingToolIds: ["stale-unpaired-id"],
    mcpServerNames: [],
    uuid: () => {
      seq += 1;
      return `e-${seq}`;
    },
  });
  const resultRecord = parseLine(out.lines.at(-1));
  const syntheticRecord = parseLine(out.lines[1]);
  expect(JSON.stringify(syntheticRecord)).toContain('"tool_use_id":"stale-unpaired-id"');
  expect(JSON.stringify(syntheticRecord)).toContain('"is_error":true');
  expect(JSON.stringify(resultRecord)).not.toContain("stale-unpaired-id");
  expect(JSON.stringify(resultRecord)).toContain('"is_error":true');
  expect(JSON.stringify(resultRecord)).toContain("exit status 1");

  // A command's result is an error by the exit code `agy` recorded for its step, never by what the command printed.
  expect(isMirroredCommandError(2, "Command exited with code 2.")).toBe(true);
  expect(isMirroredCommandError(0, "Command output:\nCommand exited with code 2.")).toBe(false);
});

/** A user turn, the `CHECKPOINT` `agy` writes when it compacts, and the next user turn. */
function compactionChunk(): string {
  return [
    stepLine([
      ["type", "USER_INPUT"],
      ["source", "USER_EXPLICIT"],
      ["created_at", "2026-11-22T19:40:00Z"],
      ["content", wrapUser("Run the suites")],
    ]),
    stepLine([
      ["type", "CHECKPOINT"],
      ["source", "SYSTEM"],
      ["created_at", "2026-11-22T19:50:00Z"],
      ["input_tokens", CHECKPOINT_INPUT_TOKENS],
      ["cache_read_tokens", CHECKPOINT_CACHED_TOKENS],
      ["content", "# Resuming from a compaction\n\nThe mac suite passed."],
    ]),
    stepLine([
      ["type", "USER_INPUT"],
      ["source", "USER_EXPLICIT"],
      ["created_at", "2026-11-22T19:51:00Z"],
      ["content", wrapUser("Now linux")],
    ]),
  ].join("\n");
}

test("a compaction agy made in a standalone session ends the mirrored transcript there, with its summary first", () => {
  let seq = 0;
  const out = mirrorAgyChunkToClaudeLines(compactionChunk(), {
    owner: OWNER,
    initialParentUuid: null,
    minStepTimestampMs: undefined,
    initialPendingToolIds: [],
    mcpServerNames: [],
    uuid: () => {
      seq += 1;
      return `c-${seq}`;
    },
  });

  const [before, boundary, summary, after] = out.lines.map(parseLine);
  expect(before).toMatchObject({ type: "user", message: { content: "Run the suites" } });
  expect(boundary).toMatchObject({
    type: "system",
    subtype: "compact_boundary",
    parentUuid: null,
    logicalParentUuid: stringField(before, "uuid"),
    compactMetadata: { trigger: "auto", preTokens: CHECKPOINT_INPUT_TOKENS + CHECKPOINT_CACHED_TOKENS },
  });
  expect(summary).toMatchObject({ isCompactSummary: true, parentUuid: stringField(boundary, "uuid") });
  expect(JSON.stringify(summary?.message)).toContain("The mac suite passed.");
  expect(after).toMatchObject({
    parentUuid: stringField(summary, "uuid"),
    message: { content: "Now linux" },
  });
  expect(out.lines).toHaveLength(MIRRORED_COMPACTION_LINES);
});
