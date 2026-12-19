import { expect, test } from "bun:test";
import { announced, resultsOf, type TranscriptLines, written } from "./_acp-background-turn-scene.ts";
import { closeTurn, openTurn, quiet, settled } from "./_acp-background-turn-world.ts";
import { controlLine, updateEnvelope } from "./_acp-fake.ts";
import type { SteerWorld } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";

/*
 * What happens when a planner step arrives in `agy`'s transcript after a Stop cancelled a held prompt while an ACP
 * self-turn was open (`acp-wakeup-copies.service.ts`): the longest word-boundary suffix of what the ended turns drew
 * is stripped as a prefix of that step, never mid-word, never when no Stop cancelled a self-turn, never while a new
 * ACP self-turn is open (where `undrawnOf` aligns against `acpTurnText`), and the cancelled flag stays alive across
 * an earlier step that leaves trailing unrecorded text.
 */

const STREAMED = "Suite started.";

function said(text: string): JsonRecord {
  return updateEnvelope({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
}

function blockTextsOf(frame: JsonRecord): readonly string[] {
  if (frame.type !== "assistant") {
    return [];
  }
  return arrayField(recordField(frame, "message"), "content").flatMap((block): string[] => {
    if (!isJsonRecord(block)) {
      return [];
    }
    const text = stringField(block, "text");
    if (stringField(block, "type") === "text" && text !== undefined) {
      return [text];
    }
    return [];
  });
}

function assistantTexts(world: SteerWorld): readonly string[] {
  return world.harness.emitted.flatMap(blockTextsOf);
}

/** Ends the person's turn at its streamed reply while `agy` keeps holding `firstPrompt`. */
async function endPersonTurn(world: SteerWorld, lines: TranscriptLines): Promise<void> {
  written(world, lines.reply(STREAMED));
  await quiet(world);
  await waitUntil(() => resultsOf(world.harness.emitted).length === 1, "the person's turn ended");
}

/** Cancels the held prompt with Stop, waits for the cancel, and resolves `firstPrompt` as cancelled. */
async function stopAndFinishCancelled(world: SteerWorld): Promise<void> {
  world.stdin.push(controlLine("stop-1", { subtype: "interrupt" }));
  await settled(world);
  world.firstPrompt.resolve({ kind: "result", result: { stopReason: "cancelled" } });
  await settled(world);
}

test("a quiet-ended self-turn followed by a stopped self-turn strips both prefixes across turns", async () => {
  const { world, lines } = await openTurn();
  try {
    await endPersonTurn(world, lines);
    world.agy.emit(said("The "));
    await quiet(world);
    world.agy.emit(said("tests "));
    await settled(world);
    await stopAndFinishCancelled(world);
    const before = assistantTexts(world).length;
    written(world, lines.reply("The tests passed."));
    await settled(world);
    expect(assistantTexts(world).slice(before)).toEqual(["passed."]);
  } finally {
    await closeTurn(world);
  }
});

test("a cancelled self-turn prefix is not stripped while a new ACP self-turn is open", async () => {
  const { world, lines } = await openTurn();
  try {
    await endPersonTurn(world, lines);
    world.agy.emit(said("The "));
    await settled(world);
    await stopAndFinishCancelled(world);
    // Open a new ACP self-turn that says "The tests ", then background a call so `hasAcpTextOutput` resets.
    world.agy.emit(said("The tests "));
    await settled(world);
    await announced(world, "cmd-1", "echo hi");
    written(world, lines.background("echo hi"));
    await settled(world);
    const before = assistantTexts(world).length;
    written(world, lines.reply("The tests passed."));
    await settled(world);
    // `undrawnOf` trims `acpTurnText` before calling `replyTailOf`, so the space stays; stripping `"The "` first would duplicate `"tests "`.
    expect(assistantTexts(world).slice(before)).toEqual([" passed."]);
  } finally {
    await closeTurn(world);
  }
});

test("a cancelled self-turn prefix stops at word boundaries and leaves unrelated words whole", async () => {
  const { world, lines } = await openTurn();
  try {
    await endPersonTurn(world, lines);
    world.agy.emit(said("The"));
    await settled(world);
    await stopAndFinishCancelled(world);
    const before = assistantTexts(world).length;
    written(world, lines.reply("Therefore, it ran."));
    await settled(world);
    expect(assistantTexts(world).slice(before)).toEqual(["Therefore, it ran."]);
  } finally {
    await closeTurn(world);
  }
});

test("an un-cancelled quiet self-turn never strips a prefix from a longer step", async () => {
  const { world, lines } = await openTurn();
  try {
    await endPersonTurn(world, lines);
    world.agy.emit(said("The "));
    await quiet(world);
    world.firstPrompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
    await settled(world);
    const before = assistantTexts(world).length;
    written(world, lines.reply("The build failed."));
    await settled(world);
    expect(assistantTexts(world).slice(before)).toEqual(["The build failed."]);
  } finally {
    await closeTurn(world);
  }
});

test("the cancelled flag survives an earlier step that leaves trailing unrecorded text", async () => {
  const { world, lines } = await openTurn();
  try {
    await endPersonTurn(world, lines);
    world.agy.emit(said("First "));
    await quiet(world);
    world.agy.emit(said("The "));
    await settled(world);
    await stopAndFinishCancelled(world);
    const before = assistantTexts(world).length;
    written(world, lines.reply("First"));
    await settled(world);
    written(world, lines.reply("The tests passed."));
    await settled(world);
    expect(assistantTexts(world).slice(before)).toEqual(["tests passed."]);
  } finally {
    await closeTurn(world);
  }
});

test("stopping a thought-only self-turn never leaks the cancelled flag into a later quiet turn", async () => {
  const { world, lines } = await openTurn();
  try {
    await endPersonTurn(world, lines);
    world.agy.emit(
      updateEnvelope({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Hmm." } }),
    );
    await settled(world);
    await stopAndFinishCancelled(world);
    world.agy.emit(said("The "));
    await quiet(world);
    const before = assistantTexts(world).length;
    written(world, lines.reply("The build failed."));
    await settled(world);
    expect(assistantTexts(world).slice(before)).toEqual(["The build failed."]);
  } finally {
    await closeTurn(world);
  }
});
