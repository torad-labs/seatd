import { expect, test } from "bun:test";
import {
  type CompactionWorld,
  compact,
  endTurn,
  finishCommand,
  isResultOf,
  runCommand,
  say,
  startTurn,
  transcriptRecords,
} from "./_acp-compaction-world.ts";
import { updateEnvelope } from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";

/*
 * What a session on `agy` says and calls is in the Claude transcript as each block of it is finished, one line for a
 * block, as Claude Code writes one. An app that follows a session by its transcript shows a call while it runs, and
 * what was said before it, only then.
 */

/** Each block written, in order: its kind, what it says or the call it makes, and why its message ended. */
function writtenBlocks(world: CompactionWorld): readonly (readonly (string | null | undefined)[])[] {
  return assistantLines(world).flatMap((line) => {
    const message = recordField(line, "message");
    return blocksOf(line).map((block) => [
      stringField(block, "type"),
      stringField(block, "text") ?? stringField(block, "thinking") ?? stringField(block, "id"),
      stringField(message, "stop_reason") ?? null,
    ]);
  });
}

function blocksOf(line: JsonRecord): readonly JsonRecord[] {
  return arrayField(recordField(line, "message"), "content").filter(isJsonRecord);
}

function assistantLines(world: CompactionWorld): readonly JsonRecord[] {
  return transcriptRecords(world).filter((line) => line.type === "assistant");
}

async function think(world: CompactionWorld, text: string): Promise<void> {
  world.agy.emit(updateEnvelope({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } }));
  await waitUntil(() => JSON.stringify(world.harness.emitted).includes(text));
}

async function untilWritten(world: CompactionWorld, text: string): Promise<void> {
  await waitUntil(() => world.harness.transcriptLines.some((line) => line.includes(text)));
}

test("a call is in the transcript while it runs, with what was thought and said before it", async () => {
  const world = await startTurn();
  await think(world, "Which suite?");
  await say(world, "The mac one.");
  await runCommand(world, "cmd-1");
  await untilWritten(world, '"id":"cmd-1"');
  const whileItRuns = writtenBlocks(world);
  const results = transcriptRecords(world).filter((line) => isResultOf(line, "cmd-1"));
  await finishCommand(world, "cmd-1");
  await endTurn(world);

  expect(whileItRuns).toEqual([
    ["thinking", "Which suite?", null],
    ["text", "The mac one.", "tool_use"],
    ["tool_use", "cmd-1", "tool_use"],
  ]);
  expect(results).toEqual([]);
  expect(writtenBlocks(world)).toEqual(whileItRuns);
});

test("the lines of a message share its id and follow one another, and Desktop's frame of it has the last one's id", async () => {
  const world = await startTurn();
  await say(world, "The mac one.");
  await runCommand(world, "cmd-1");
  await runCommand(world, "cmd-2");
  await finishCommand(world, "cmd-1");
  await finishCommand(world, "cmd-2");
  await say(world, "Both passed.");
  await endTurn(world);

  const records = transcriptRecords(world);
  const lines = assistantLines(world);
  const ids = lines.map((line) => stringField(recordField(line, "message"), "id"));
  const frames = world.harness.emitted.filter((line) => line.type === "assistant");
  expect(ids).toEqual([ids[0], ids[0], ids[0], ids[3]]);
  expect(ids[3]).not.toBe(ids[0]);
  // From the first thing said to the last, each line's parent is the line before it: no line is left out of the chain.
  const from = records.findIndex((line) => line.uuid === lines[0]?.uuid);
  expect(records.slice(from + 1).map((line) => line.parentUuid)).toEqual(
    records.slice(from, -1).map((line) => line.uuid),
  );
  expect(frames.map((frame) => frame.uuid)).toEqual([lines[2]?.uuid, lines[3]?.uuid]);
  const blocks = lines.map(blocksOf);
  expect(blocks.map((written) => written.length)).toEqual([1, 1, 1, 1]);
  expect(frames.map(blocksOf)).toEqual([blocks.slice(0, -1).flat(), blocks.slice(-1).flat()]);
});

test("a call the turn's end answers is written once, before its answer", async () => {
  const world = await startTurn();
  await runCommand(world, "cmd-1");
  await untilWritten(world, '"id":"cmd-1"');
  await endTurn(world);

  const records = transcriptRecords(world);
  const calls = records.flatMap((line, at) => {
    if (JSON.stringify(line.message ?? {}).includes('"id":"cmd-1"')) {
      return [at];
    }
    return [];
  });
  const answers = records.flatMap((line, at) => {
    if (isResultOf(line, "cmd-1")) {
      return [at];
    }
    return [];
  });
  expect([calls.length, answers.length]).toEqual([1, 1]);
  expect(answers[0]).toBeGreaterThan(calls[0] ?? records.length);
});

test("a call agy compacted away while it ran is written once, before the boundary, and its result never", async () => {
  const world = await startTurn();
  await say(world, "The mac one.");
  await runCommand(world, "cmd-1");
  compact(world, 0);
  await waitUntil(() => transcriptRecords(world).some((line) => line.isCompactSummary === true));
  await endTurn(world);

  const records = transcriptRecords(world);
  const boundaryAt = records.findIndex((line) => line.subtype === "compact_boundary");
  expect(writtenBlocks(world)).toEqual([
    ["text", "The mac one.", "tool_use"],
    ["tool_use", "cmd-1", "tool_use"],
  ]);
  expect(records.slice(boundaryAt).filter((line) => line.type === "assistant")).toEqual([]);
  expect(records.filter((line) => isResultOf(line, "cmd-1"))).toEqual([]);
});
