import { expect, test } from "bun:test";
import {
  CHECKPOINT_STEP,
  compact,
  endTurn,
  finishCommand,
  isResultOf,
  PRE_TOKENS,
  runCommand,
  say,
  startTurn,
  transcriptRecords,
} from "./_acp-compaction-world.ts";
import { updateOf } from "./_acp-fake-connection.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField, wireObject } from "./acp-json.policy.ts";
import { fullCheckpointSummaryOf, parseWakeupStepsFromChunk } from "./acp-wakeup.policy.ts";

/*
 * Behavior tests for `agy` compacting its own context mid-conversation: the Claude transcript of the same
 * conversation ends there too, with `agy`'s summary as the start of what a model resuming it reads, so the
 * transcript never outgrows what `agy` itself holds. The compaction never lands between a tool call and its result.
 */

const PRE_TOKENS_OF_LINE = 520_585;
const UNWRITTEN_STEP = 999;

function indexWhere(records: readonly JsonRecord[], predicate: (line: JsonRecord) => boolean): number {
  return records.findIndex(predicate);
}

test("the transcript ends where agy compacted, and what follows continues from agy's summary", async () => {
  const world = await startTurn();
  await runCommand(world, "cmd-1");
  await finishCommand(world, "cmd-1");
  compact(world);
  await say(world, "Linux next.");
  await endTurn(world);

  const records = transcriptRecords(world);
  const boundaryAt = indexWhere(records, (line) => line.subtype === "compact_boundary");
  const boundary = records[boundaryAt];
  const before = records[boundaryAt - 1];
  const summary = records[boundaryAt + 1];
  const after = records[boundaryAt + 2];
  expect(isResultOf(before ?? {}, "cmd-1")).toBe(true);
  expect(boundary).toMatchObject({
    type: "system",
    parentUuid: null,
    logicalParentUuid: before?.uuid,
    compactMetadata: { trigger: "auto", preTokens: PRE_TOKENS },
  });
  expect(summary).toMatchObject({ type: "user", isCompactSummary: true, parentUuid: boundary?.uuid });
  expect(JSON.stringify(summary?.message)).toContain("The mac suite passed; linux is next.");
  expect(after).toMatchObject({ type: "assistant", parentUuid: summary?.uuid });
  expect(JSON.stringify(after?.message)).toContain("Linux next.");
  expect(
    world.harness.emitted.filter((line) => line.type === "system" && line.subtype === "compact_boundary"),
  ).toEqual([
    expect.objectContaining(
      wireObject([
        [
          "compact_metadata",
          wireObject([
            ["trigger", "auto"],
            ["pre_tokens", PRE_TOKENS],
          ]),
        ],
      ]),
    ),
  ]);
});

test("a tool call still running when agy compacts is one agy no longer holds: the compaction lands at once, the late result stays out of the transcript, and the turn's end does not answer the call as unfinished", async () => {
  const world = await startTurn();
  await runCommand(world, "cmd-1");
  compact(world);
  await waitUntil(() => transcriptRecords(world).some((line) => line.isCompactSummary === true));
  const whenCompacted = transcriptRecords(world);
  world.agy.emit(
    updateOf({
      sessionUpdate: "tool_call_update",
      toolCallId: "cmd-1",
      status: "completed",
      rawOutput: "ok",
    }),
  );
  await waitUntil(() => world.harness.emitted.some((line) => isResultOf(line, "cmd-1")));
  await say(world, "Linux next.");
  await endTurn(world);

  const records = transcriptRecords(world);
  const callAt = indexWhere(records, (line) => JSON.stringify(line.message ?? {}).includes('"id":"cmd-1"'));
  const boundaryAt = indexWhere(records, (line) => line.subtype === "compact_boundary");
  expect(whenCompacted.at(-1)).toMatchObject({ type: "user", isCompactSummary: true });
  expect(callAt).toBeGreaterThanOrEqual(0);
  expect(boundaryAt).toBeGreaterThan(callAt);
  expect(records.filter((line) => isResultOf(line, "cmd-1"))).toEqual([]);
  expect(records.at(-1)).toMatchObject({ type: "assistant", parentUuid: records[boundaryAt + 1]?.uuid });
  expect(records.filter((line) => line.subtype === "compact_boundary")).toHaveLength(1);

  // Still running at the turn's end, it has no result yet: its own, when it comes, is the one Desktop is shown.
  const unended = await startTurn();
  await runCommand(unended, "cmd-1");
  compact(unended);
  await waitUntil(() => transcriptRecords(unended).some((line) => line.isCompactSummary === true));
  await say(unended, "Linux next.");
  await endTurn(unended);
  expect(unended.harness.emitted.filter((line) => isResultOf(line, "cmd-1"))).toEqual([]);
});

test("what agy drew after it compacted follows the boundary when the compaction is seen late, though the transcript held it already", async () => {
  const world = await startTurn();
  await say(world, "Linux next.");
  await runCommand(world, "cmd-2");
  await waitUntil(() => JSON.stringify(transcriptRecords(world)).includes('"id":"cmd-2"'));
  compact(world, 0);
  await finishCommand(world, "cmd-2");
  await endTurn(world);

  const records = transcriptRecords(world);
  const boundaryAt = indexWhere(records, (line) => line.subtype === "compact_boundary");
  // What a model resuming the transcript reads: the summary, then the words, the call and its result, in one chain.
  const resumed = records.slice(boundaryAt + 1);
  const [summary, words, call, result] = resumed;
  expect(summary).toMatchObject({ isCompactSummary: true });
  expect(JSON.stringify(words?.message)).toContain("Linux next.");
  expect(JSON.stringify(call?.message)).toContain('"id":"cmd-2"');
  expect(isResultOf(result ?? {}, "cmd-2")).toBe(true);
  expect(resumed.slice(1).map((line) => line.parentUuid)).toEqual(
    resumed.slice(0, -1).map((line) => line.uuid),
  );
  // A reader that resumes takes in every line of the file with a message's id, so no line before the boundary has it.
  const idsOf = (lines: readonly JsonRecord[]): unknown[] =>
    lines.filter((line) => line.type === "assistant").map((line) => recordField(line, "message")?.id);
  const [again, ...others] = new Set(idsOf(resumed));
  expect(others).toEqual([]);
  const original = records.slice(0, boundaryAt);
  expect(idsOf(original)).not.toContain(again);
  // A late boundary copies the live call for a future resume. It must not draw it a second time.
  expect(world.harness.emitted.filter((line) => line.type === "assistant").map((line) => line.uuid)).toEqual(
    original.filter((line) => line.type === "assistant").map((line) => line.uuid),
  );
});

test("a cut CHECKPOINT preserves the pre-token count and identifies the full summary by step", () => {
  const line =
    '{"step_index":446,"source":"SYSTEM","type":"CHECKPOINT","created_at":"2026-11-22T13:01:16Z","input_tokens":20309,"cache_read_tokens":500276,' +
    '"content":"# Resuming from a compaction","truncated_fields":["content"]}';

  const steps = parseWakeupStepsFromChunk(line);
  expect(steps).toEqual([
    {
      kind: "checkpoint",
      stepIndex: CHECKPOINT_STEP,
      summary: "# Resuming from a compaction",
      isTruncated: true,
      preTokens: PRE_TOKENS_OF_LINE,
      createdAtMs: Date.parse("2026-11-22T13:01:16Z"),
    },
  ]);
  const stepIndex = steps[0]?.stepIndex;
  if (stepIndex === undefined) {
    throw new Error("checkpoint lost its transcript position");
  }
  const full = [
    "ed line of an earlier step",
    '{"step_index":174,"type":"CHECKPOINT","content":"older summary"}',
    '{"step_index":446,"type":"CHECKPOINT","content":"the whole summary"}',
    '{"step_index":447,"type":"PLANNER_RESPONSE","content":"mentions CHECKPOINT"}',
  ].join("\n");

  expect(fullCheckpointSummaryOf(full, stepIndex)).toBe("the whole summary");
  expect(fullCheckpointSummaryOf(full, UNWRITTEN_STEP)).toBeUndefined();
});
