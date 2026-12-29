import { expect, test } from "bun:test";
import {
  type CompactionWorld,
  endTurn,
  finishCommand,
  isResultOf,
  runCommand,
  say,
  startTurn,
} from "./_acp-compaction-world.ts";
import { updateOf } from "./_acp-fake-connection.ts";
import { transcriptRecords } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";

/*
 * Whoever follows a conversation by its transcript (the phone app does) sees what `agy` does while it does it: each
 * thing `agy` finishes writing is there at once, and a tool's call is there while the tool runs. Written only with
 * the call's result, a session showed nothing for as long as each tool took, and looked frozen.
 */

/** What each of the model's lines holds, in order: the kind of each of its blocks, and its words or its call. */
function writtenLines(world: CompactionWorld): readonly string[] {
  return transcriptRecords(world)
    .filter((line) => line.type === "assistant")
    .map((line) =>
      arrayField(recordField(line, "message"), "content")
        .filter(isJsonRecord)
        .map((block) => {
          const words =
            stringField(block, "id") ?? stringField(block, "thinking") ?? stringField(block, "text");
          return `${stringField(block, "type")}: ${words}`;
        })
        .join(" + "),
    );
}

function think(world: CompactionWorld, text: string): void {
  world.agy.emit(updateOf({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } }));
}

function chained(records: readonly JsonRecord[]): boolean {
  return records.every((line, index) => index === 0 || line.parentUuid === records[index - 1]?.uuid);
}

test("a call is in the transcript while its tool runs, after what agy thought and said before it", async () => {
  const world = await startTurn();
  think(world, "The suites first.");
  await say(world, "Running them.");
  await waitUntil(() => writtenLines(world).length > 0);
  expect(writtenLines(world)).toEqual(["thinking: The suites first."]);

  await runCommand(world, "cmd-1");
  await runCommand(world, "cmd-2");
  await waitUntil(() => writtenLines(world).includes("tool_use: cmd-2"));
  const whileRunning = transcriptRecords(world);
  const drawn = ["thinking: The suites first.", "text: Running them.", "tool_use: cmd-1", "tool_use: cmd-2"];
  expect(writtenLines(world)).toEqual(drawn);
  const committed = world.harness.emitted.filter((line) => line.type === "assistant");
  expect(committed.map((frame) => frame.uuid)).toEqual(
    whileRunning.filter((line) => line.type === "assistant").map((line) => line.uuid),
  );
  expect(whileRunning.some((line) => isResultOf(line, "cmd-1") || isResultOf(line, "cmd-2"))).toBe(false);

  await finishCommand(world, "cmd-2");
  await finishCommand(world, "cmd-1");
  await say(world, "Both passed.");
  await endTurn(world);
  const records = transcriptRecords(world);
  // Nothing written while they ran is written again, and the turn's lines are one chain.
  expect(records.slice(0, whileRunning.length)).toEqual([...whileRunning]);
  expect(writtenLines(world)).toEqual([...drawn, "text: Both passed."]);
  expect(chained(records.filter((line) => line.type === "user" || line.type === "assistant"))).toBe(true);
});

test("the lines of one message carry its id, and say why it stopped once that is known", async () => {
  const world = await startTurn();
  think(world, "The suites first.");
  await runCommand(world, "cmd-1");
  await finishCommand(world, "cmd-1");
  think(world, "They passed.");
  await say(world, "Both passed.");
  await endTurn(world);

  const messages = transcriptRecords(world)
    .filter((line) => line.type === "assistant")
    .map((line) => recordField(line, "message"));
  const [first, second, third, fourth] = messages.map((message) => stringField(message, "id"));
  expect(second).toBe(first);
  expect(fourth).toBe(third);
  expect(third).not.toBe(first);
  expect(messages.map((message) => message?.stop_reason)).toEqual(["tool_use", "tool_use", null, "end_turn"]);
});

test("Desktop can reconcile every block with its saved row, even on a late duplicate result", async () => {
  const world = await startTurn();
  await say(world, "Running them.");
  await runCommand(world, "cmd-1");
  await finishCommand(world, "cmd-1");
  await say(world, "It passed.");
  await finishCommand(world, "cmd-1");
  await endTurn(world);
  expect(writtenLines(world)).toEqual(["text: Running them.", "tool_use: cmd-1", "text: It passed."]);
  expect(transcriptRecords(world).filter((line) => isResultOf(line, "cmd-1"))).toHaveLength(1);
  const lines = transcriptRecords(world).filter((line) => line.type === "assistant");
  const shown = world.harness.emitted.filter((line) => line.type === "assistant");
  const messageOf = (line: JsonRecord): string | undefined => stringField(recordField(line, "message"), "id");
  expect(shown.map((frame) => frame.uuid)).toEqual(lines.map((line) => line.uuid));
  expect(shown.map(messageOf)).toEqual(lines.map(messageOf));
  expect(shown.map((frame) => recordField(frame, "message")?.content)).toEqual(
    lines.map((line) => recordField(line, "message")?.content),
  );
});

test("a call its turn ended without an answer to is still written once, and before its answer", async () => {
  const world = await startTurn();
  await runCommand(world, "cmd-1");
  await waitUntil(() => writtenLines(world).includes("tool_use: cmd-1"));
  const beforeStop = transcriptRecords(world);
  expect(beforeStop.some((line) => isResultOf(line, "cmd-1"))).toBe(false);
  await endTurn(world, "cancelled");

  const records = transcriptRecords(world);
  const answeredAt = records.findIndex((line) => isResultOf(line, "cmd-1"));
  expect(writtenLines(world)).toEqual(["tool_use: cmd-1"]);
  expect(records.slice(0, beforeStop.length)).toEqual([...beforeStop]);
  expect(records[answeredAt - 1]).toMatchObject({ type: "assistant" });
  expect(records.filter((line) => isResultOf(line, "cmd-1"))).toHaveLength(1);
});

test("a turn stopped in the middle of a thought says so on its last line, after the words written before it", async () => {
  const world = await startTurn();
  await say(world, "Running them.");
  think(world, "Which first?");
  await endTurn(world, "cancelled");

  expect(writtenLines(world)).toEqual(["text: Running them.", "thinking: Which first?"]);
  const reasons = transcriptRecords(world)
    .filter((line) => line.type === "assistant")
    .map((line) => recordField(line, "message")?.stop_reason);
  expect(reasons[0]).toBeNull();
  expect(reasons[1]).toBeString();
});
