import { expect, test } from "bun:test";
import {
  answerTurn,
  askAgain,
  COMPACT_AT,
  type CompactionWorld,
  closeSession,
  compact,
  endTurn,
  isResultOf,
  say,
  startTurn,
  transcriptRecords,
} from "./_acp-compaction-world.ts";
import { controlLine, updateEnvelope } from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";
import { parseAgyTranscriptUsage } from "./acp-transcript.policy.ts";

/*
 * Behavior tests for what Desktop is told while `agy` compacts: a turn begun with `agy`'s context at its compaction
 * point has nothing to draw for a minute or more, which reads as a session that stopped, and an interrupt then
 * throws the compaction away. So Desktop is told `agy` is compacting, as Claude Code tells it of its own, until
 * `agy` has compacted or the turn shows otherwise.
 */

/** What `agy` held on November 25, 2026 before a prompt it answered 75 seconds later, having compacted first. */
const PAST_COMPACT_AT = 512_294;
/** The most a model call held, of 24,267 in 250 real conversations, with no compaction before the next. */
const BELOW_COMPACT_AT = 511_768;
/** That call's own counts in `agy`'s transcript: uncached input, cached input and output. */
const LAST_CALL_INPUT = 3034;
const LAST_CALL_CACHE_READ = 508_151;
const LAST_CALL_OUTPUT = 1109;
const PERMISSION_REQUEST_ID = 7;

const COMPACTING: JsonRecord = { status: "compacting" };
const COMPACTED: JsonRecord = wireObject([
  ["status", null],
  ["compact_result", "success"],
]);
const NO_LONGER: JsonRecord = { status: null };

/** The same as the trace was told it. */
function compactionsOf(world: CompactionWorld): readonly string[] {
  return world.told.filter((fact) => fact.kind === "compaction").map(({ status }) => status);
}

function isStatus(line: JsonRecord): boolean {
  return line.type === "system" && line.subtype === "status";
}

/** What Desktop was told of `agy` compacting, in order: `compacting`, then `null` when it no longer is. */
function compactingStatusesOf(world: CompactionWorld): readonly JsonRecord[] {
  return world.harness.emitted.filter(isStatus).map((line) =>
    wireObject([
      ["status", line.status],
      ["compact_result", line.compact_result],
    ]),
  );
}

test("a turn begun with agy's context at its compaction point tells Desktop agy is compacting, until it has", async () => {
  const world = await startTurn(PAST_COMPACT_AT);
  const whileWaiting = compactingStatusesOf(world);
  compact(world);
  await waitUntil(() => transcriptRecords(world).some((line) => line.isCompactSummary === true));
  await say(world, "Linux next.");
  await endTurn(world);

  const { emitted } = world.harness;
  const closedAt = emitted.findIndex((line) => isStatus(line) && line.status === null);
  expect(whileWaiting).toEqual([COMPACTING]);
  expect(compactingStatusesOf(world)).toEqual([COMPACTING, COMPACTED]);
  expect(compactionsOf(world)).toEqual(["started", "finished"]);
  // Claude Code says its compaction is over before it draws the boundary, and so does the bridge.
  expect(closedAt).toBeGreaterThanOrEqual(0);
  expect(emitted.findIndex((line) => line.subtype === "compact_boundary")).toBeGreaterThan(closedAt);
});

test("a turn begun with exactly the compaction point's tokens tells Desktop agy is compacting too", async () => {
  const world = await startTurn(COMPACT_AT);
  const whileWaiting = compactingStatusesOf(world);
  await endTurn(world);

  expect(whileWaiting).toEqual([COMPACTING]);
});

test("a turn begun below agy's compaction point says nothing of compacting", async () => {
  const world = await startTurn(BELOW_COMPACT_AT);
  await say(world, "Linux next.");
  await endTurn(world);

  expect(compactingStatusesOf(world)).toEqual([]);
});

test("an agent that never compacts on its own says nothing of compacting, whatever its context holds", async () => {
  const world = await startTurn(PAST_COMPACT_AT, "never");
  await say(world, "Linux next.");
  await endTurn(world);

  expect(compactingStatusesOf(world)).toEqual([]);
});

test("an interrupt while agy compacts ends the status before the turn's result, and the next turn says agy is compacting again", async () => {
  const world = await startTurn(PAST_COMPACT_AT);
  world.stdin.push(controlLine("stop-1", { subtype: "interrupt" }));
  await waitUntil(() => world.agy.calls.some((call) => call.method === "session/cancel"));
  await answerTurn(world, "cancelled");
  const { emitted } = world.harness;
  const afterInterrupt = compactingStatusesOf(world);
  const endedAt = emitted.findLastIndex(isStatus);
  const resultAt = emitted.findLastIndex((line) => line.type === "result");
  await askAgain(world);
  await closeSession(world);

  expect(afterInterrupt).toEqual([COMPACTING, NO_LONGER]);
  expect(resultAt).toBeGreaterThan(endedAt);
  expect(compactingStatusesOf(world)).toEqual([COMPACTING, NO_LONGER, COMPACTING, NO_LONGER]);
  expect(compactionsOf(world)).toEqual(["started", "over", "started", "over"]);
});

test("a turn interrupted once agy has compacted leaves the next turn nothing to say of compacting", async () => {
  const world = await startTurn(PAST_COMPACT_AT);
  compact(world);
  await waitUntil(() => transcriptRecords(world).some((line) => line.isCompactSummary === true));
  await answerTurn(world, "cancelled");
  await askAgain(world);
  await closeSession(world);

  expect(compactingStatusesOf(world)).toEqual([COMPACTING, COMPACTED]);
});

test("agy answering with no compaction seen ends the compacting status once", async () => {
  const world = await startTurn(PAST_COMPACT_AT);
  await say(world, "Linux next.");
  const onceAnswering = compactingStatusesOf(world);
  await endTurn(world);

  expect(onceAnswering).toEqual([COMPACTING, NO_LONGER]);
  expect(compactingStatusesOf(world)).toEqual([COMPACTING, NO_LONGER]);
});

test("agy asking permission for a call it has not drawn ends the compacting status", async () => {
  const world = await startTurn(PAST_COMPACT_AT);
  world.agy.emit({
    jsonrpc: "2.0",
    id: PERMISSION_REQUEST_ID,
    method: "session/request_permission",
    params: {
      sessionId: "agy-sess-1",
      toolCall: { toolCallId: "cmd-9", kind: "execute", title: "run_command", rawInput: {} },
      options: [{ optionId: "allow", kind: "allow_once", name: "Allow" }],
    },
  });
  await waitUntil(() => JSON.stringify(world.harness.emitted).includes("cmd-9"));
  const { emitted } = world.harness;
  const whenAsked = compactingStatusesOf(world);
  const endedAt = emitted.findLastIndex(isStatus);
  const askedAt = emitted.findIndex((line) => JSON.stringify(line).includes("cmd-9"));
  await endTurn(world);

  expect(whenAsked).toEqual([COMPACTING, NO_LONGER]);
  expect(askedAt).toBeGreaterThan(endedAt);
});

test("a command's end, which no model call draws, does not end the compacting status", async () => {
  const world = await startTurn(PAST_COMPACT_AT);
  // The bridge shows the result of a call it never saw begin, which is the moment this test looks at.
  world.agy.emit(
    updateEnvelope({
      sessionUpdate: "tool_call_update",
      toolCallId: "cmd-0",
      status: "completed",
      rawOutput: "ok",
    }),
  );
  await waitUntil(() => world.harness.emitted.some((line) => isResultOf(line, "cmd-0")));
  const afterTheCommand = compactingStatusesOf(world);
  await endTurn(world);

  expect(afterTheCommand).toEqual([COMPACTING]);
});

test("agy's transcript says nothing of its context's size once a compaction follows its last call", () => {
  const call = JSON.stringify(
    wireObject([
      ["type", "PLANNER_RESPONSE"],
      ["input_tokens", LAST_CALL_INPUT],
      ["cache_read_tokens", LAST_CALL_CACHE_READ],
      ["output_tokens", LAST_CALL_OUTPUT],
    ]),
  );
  const checkpoint = JSON.stringify({ type: "CHECKPOINT", content: "# Resuming from a compaction" });

  expect(parseAgyTranscriptUsage(`${call}\n${checkpoint}\n`)).toBeUndefined();
  expect(parseAgyTranscriptUsage(`${checkpoint}\n${call}\n`)).toEqual({
    inputTokens: LAST_CALL_INPUT,
    outputTokens: LAST_CALL_OUTPUT,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: LAST_CALL_CACHE_READ,
  });
});
