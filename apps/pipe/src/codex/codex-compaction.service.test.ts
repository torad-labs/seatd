import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { recordField } from "../acp/acp-json.policy.ts";
import {
  boundariesOf,
  compact,
  endTurn,
  modelCall,
  notify,
  POST_TOKENS,
  PRE_TOKENS,
  rolloutWithCompaction,
  runCommand,
  SECOND_PRE_TOKENS,
  say,
  startTurn,
  summaryTextOf,
  TRANSCRIPT_PATH,
  transcriptRecords,
} from "./_codex-compaction-world.ts";

/*
 * Behavior tests for Codex compacting its own thread mid-conversation: the Claude transcript of the same
 * conversation ends there too, starting again from what Codex keeps in the clear (its own summary is encrypted),
 * and the context Desktop is told of is the size Codex reports for the thread, cached tokens counted once.
 */

/**
 * What the first message's line says of its author, and whether its transcript row is then a meta line: a person's,
 * a program's notice, and a schedule's wake-up, which names no origin as Claude Code's own notes name none.
 */
const FIRST_MESSAGES: readonly { readonly firstMarks: JsonRecord; readonly isMeta: boolean | undefined }[] = [
  { firstMarks: {}, isMeta: undefined },
  { firstMarks: { isSynthetic: true }, isMeta: true },
  { firstMarks: { isMeta: true, wakeupSource: "schedule_wakeup" }, isMeta: true },
];

test("the transcript and Desktop usage reflect the same Codex compaction, counting cached tokens once", async () => {
  const world = await startTurn(rolloutWithCompaction);
  await runCommand(world, "cmd-1");
  modelCall(world, PRE_TOKENS);
  world.stdin.push(controlLine("ctx-before", { subtype: "get_context_usage" }));
  await waitUntil(() => findControlReply(world.emitted, "ctx-before") !== undefined);
  compact(world);
  await say(world, "Linux next.");
  await waitUntil(() => boundariesOf(world).length === 1);
  world.stdin.push(controlLine("ctx-after", { subtype: "get_context_usage" }));
  await waitUntil(() => findControlReply(world.emitted, "ctx-after") !== undefined);
  await endTurn(world);

  const records = transcriptRecords(world);
  const boundaryAt = records.findIndex((line) => line.subtype === "compact_boundary");
  expect(
    records.slice(0, boundaryAt).some((line) => JSON.stringify(line).includes('"tool_use_id":"cmd-1"')),
  ).toBe(true);
  expect(records[boundaryAt]).toMatchObject({ parentUuid: null, compactMetadata: { preTokens: PRE_TOKENS } });
  expect(records[boundaryAt + 1]).toMatchObject({
    isCompactSummary: true,
    parentUuid: records[boundaryAt]?.uuid,
  });
  expect(JSON.stringify(records[boundaryAt + 2])).toContain("Linux next.");
  const summary = summaryTextOf(world);
  expect(summary).toContain("Codex compacted the conversation here");
  expect(summary).toContain("encrypted");
  expect(summary).toContain("1. Run the suites");
  expect(summary).not.toContain("AGENTS.md");
  expect(summary).toContain("Mac passed; linux is next.");
  expect(summary).toContain(TRANSCRIPT_PATH);
  const frame = world.emitted.find((line) => line.subtype === "compact_boundary");
  expect(recordField(frame, "compact_metadata")?.pre_tokens).toBe(PRE_TOKENS);

  const usedOf = (requestId: string): unknown =>
    recordField(recordField(findControlReply(world.emitted, requestId), "response"), "response")?.totalTokens;
  expect(usedOf("ctx-before")).toBe(PRE_TOKENS);
  expect(usedOf("ctx-after")).toBe(POST_TOKENS);
  const result = world.emitted.find((line) => line.type === "result");
  expect(result?.seatd_context_tokens).toBe(POST_TOKENS);
  expect(result).not.toHaveProperty("seatd_usage_source");
  const usage = recordField(result, "usage");
  expect(usage?.input_tokens).toBe(POST_TOKENS);
  expect(usage?.cache_read_input_tokens).toBe(0);
});

test("the last Codex call measures context, never turn spend, even across several calls", async () => {
  const world = await startTurn(() => undefined);
  modelCall(world, PRE_TOKENS);
  modelCall(world, SECOND_PRE_TOKENS);
  notify(world, "thread/tokenUsage/updated", {
    threadId: "another-thread",
    tokenUsage: { last: { totalTokens: POST_TOKENS } },
  });
  await endTurn(world);
  const result = world.emitted.find((line) => line.type === "result");
  expect(result?.seatd_context_tokens).toBe(SECOND_PRE_TOKENS);
  expect(result).not.toHaveProperty("seatd_usage_source");
  expect(result).not.toHaveProperty("seatd_usage_tokens");
});

test("a cumulative-only update leaves the last measured window intact for Desktop and the result", async () => {
  const world = await startTurn(() => undefined);
  const used = 8000;
  modelCall(world, used);
  notify(world, "thread/tokenUsage/updated", { tokenUsage: { total: { totalTokens: PRE_TOKENS } } });
  await say(world, "After the cumulative update.");
  world.stdin.push(controlLine("ctx", { subtype: "get_context_usage" }));
  await waitUntil(() => findControlReply(world.emitted, "ctx") !== undefined);
  await endTurn(world);
  const reply = recordField(findControlReply(world.emitted, "ctx"), "response");
  expect(recordField(reply, "response")?.totalTokens).toBe(used);
  const result = world.emitted.find((line) => line.type === "result");
  expect(result?.seatd_context_tokens).toBe(used);
  expect(result).not.toHaveProperty("seatd_usage_tokens");
});

test("a cumulative thread total without a last call measures neither context nor turn spend", async () => {
  const world = await startTurn(() => undefined);
  notify(world, "thread/tokenUsage/updated", {
    tokenUsage: { total: { inputTokens: PRE_TOKENS, outputTokens: POST_TOKENS } },
  });
  await endTurn(world);
  const result = world.emitted.find((line) => line.type === "result");
  expect(result).not.toHaveProperty("seatd_context_tokens");
  expect(result).not.toHaveProperty("seatd_usage_source");
});

test("when the rollout has no line for the compaction yet, it continues from what the bridge itself wrote", async () => {
  // The first message as a person's, then as ones recorded as a meta line: Codex was given each and kept it.
  for (const { firstMarks, isMeta } of FIRST_MESSAGES) {
    const label = JSON.stringify(firstMarks);
    const world = await startTurn(() => undefined, { firstMarks });
    await say(world, "Mac passed.");
    await runCommand(world, "cmd-1");
    compact(world);
    await say(world, "Linux next.");
    await endTurn(world);

    expect(boundariesOf(world), label).toHaveLength(1);
    expect(transcriptRecords(world).find((line) => line.uuid === "u-1")?.isMeta, label).toBe(isMeta);
    const summary = summaryTextOf(world);
    expect(summary, label).toContain("1. Run the suites");
    expect(summary, label).toContain("Mac passed.");
    expect(summary, label).not.toContain("Linux next.");
  }
});

test("an older server's thread/compacted compacts too, and the item that follows it is the same compaction", async () => {
  const world = await startTurn(rolloutWithCompaction);
  await say(world, "Mac passed.");
  notify(world, "thread/compacted", {});
  compact(world);
  await say(world, "Linux next.");
  notify(world, "thread/compacted", {});
  await endTurn(world);

  expect(boundariesOf(world)).toHaveLength(1);
  expect(summaryTextOf(world)).toContain("1. Run the suites");
});

test("a later compaction records what the thread held before it, whichever order Codex reported the first in", async () => {
  const world = await startTurn(rolloutWithCompaction);
  modelCall(world, PRE_TOKENS);
  compact(world, { isItemFirst: true });
  await waitUntil(() => boundariesOf(world).length === 1);
  modelCall(world, SECOND_PRE_TOKENS);
  compact(world);
  await waitUntil(() => boundariesOf(world).length === 2);
  await endTurn(world);

  expect(boundariesOf(world).map((line) => recordField(line, "compactMetadata")?.preTokens)).toEqual([
    PRE_TOKENS,
    SECOND_PRE_TOKENS,
  ]);
});

test("a subagent's words and its own compaction leave the session's answer and transcript as they are", async () => {
  const world = await startTurn(rolloutWithCompaction);
  await say(world, "Mac passed.");
  const agent = { threadId: "thread-subagent", turnId: "turn-subagent" };
  notify(world, "item/agentMessage/delta", { ...agent, delta: "The helper says." });
  notify(world, "item/reasoning/summaryTextDelta", { ...agent, delta: "The helper thinks." });
  notify(world, "item/completed", { ...agent, item: { id: "compaction-2", type: "contextCompaction" } });
  notify(world, "thread/compacted", agent);
  await say(world, "Linux next.");
  await endTurn(world);

  const shown = JSON.stringify([world.emitted, world.transcriptLines]);
  expect(shown).not.toContain("The helper");
  expect(shown).toContain("Linux next.");
  expect(boundariesOf(world)).toEqual([]);
});
