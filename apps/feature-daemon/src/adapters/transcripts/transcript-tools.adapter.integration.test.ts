import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync } from "node:fs";
import type { ToolRecordRules } from "#features/harnesses/harness.types.ts";
import type { TranscriptModelOutput } from "#kernel/model-output.ts";
import { readTranscriptModelOutput } from "./transcript-tools.adapter.ts";

/*
 * What a seat's transcript says of its model's output, read from real files with Claude Code's own record shapes and
 * its profile's tool rules: when the file last grew, and whether the turn waits on the model or on a tool at work.
 * What the bounded tail cannot say is unknown, never a guess.
 */

const GREW_AT_SECONDS = 1_797_822_000;
const SECOND_MS = 1000;
const GREW_AT: number = GREW_AT_SECONDS * SECOND_MS;
const LARGE_RECORD_BYTES = 300_000;
/** Enough of a record to be cut inside it. */
const PARTIAL_BYTES = 40;
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Claude Code's profile's tool records (`status.tools` in default-profiles.json). */
const CLAUDE_TOOLS: ToolRecordRules = {
  started: [
    { match: { type: "assistant" }, each: "message.content", where: { type: "tool_use" }, field: "id" },
  ],
  ended: [
    {
      match: { type: "user" },
      each: "message.content",
      where: { type: "tool_result" },
      field: "tool_use_id",
    },
  ],
};

const prompt = JSON.stringify({ type: "user", message: { role: "user", content: "build it" } });
const toolUse = (id: string): string =>
  JSON.stringify({
    type: "assistant",
    message: {
      content: [
        { type: "text", text: "running" },
        { type: "tool_use", id, name: "Bash", input: {} },
      ],
    },
  });
const toolResult = (id: string): string =>
  `{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":${JSON.stringify(id)},"content":"ok"}]}}`;
const answer = JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "done" }] } });
const quotedToolUse = JSON.stringify({
  type: "user",
  message: { content: JSON.stringify({ type: "tool_use", id: "quoted" }) },
});
const filler = JSON.stringify({ type: "progress", text: "x".repeat(LARGE_RECORD_BYTES) });

async function transcript(lines: readonly string[], ending = "\n"): Promise<string> {
  const dir = mkdtempSync("/tmp/seatd-model-output-");
  dirs.push(dir);
  const path = `${dir}/session.jsonl`;
  await Bun.write(path, `${lines.join("\n")}${ending}`);
  utimesSync(path, GREW_AT_SECONDS, GREW_AT_SECONDS);
  return path;
}

test("a tool the assistant started and no result ended is a tool at work, and the file's growth is its mtime", async () => {
  const path = await transcript([prompt, toolUse("t1"), toolResult("t1"), toolUse("t2")]);
  expect(readTranscriptModelOutput(path, CLAUDE_TOOLS)).toEqual({
    grewAt: GREW_AT,
    waitingOn: "tool",
    openTools: 1,
  });
});

test("a prompt or a tool's result leaves the model owing the next output", async () => {
  for (const lines of [
    [prompt],
    [prompt, toolUse("t1"), toolResult("t1")],
    [prompt, answer, quotedToolUse],
  ]) {
    const path = await transcript(lines);
    expect(readTranscriptModelOutput(path, CLAUDE_TOOLS)).toEqual({
      grewAt: GREW_AT,
      waitingOn: "model",
      openTools: 0,
    });
  }
});

test("what the bounded tail cannot say is unknown", async () => {
  const unknown: TranscriptModelOutput = { grewAt: GREW_AT, waitingOn: "unknown", openTools: undefined };
  // A tool may have started before a cut tail that holds no tool record.
  const cut = await transcript([toolUse("long"), filler, answer]);
  expect(readTranscriptModelOutput(cut, CLAUDE_TOOLS)).toEqual(unknown);
  // A record still being written cannot be read.
  const partial = await transcript([prompt, toolUse("t1").slice(0, PARTIAL_BYTES)], "");
  expect(readTranscriptModelOutput(partial, CLAUDE_TOOLS)).toEqual(unknown);
});

test("a cut tail that holds a tool's records still says who the turn waits on", async () => {
  const path = await transcript([toolUse("old"), filler, toolUse("t1")]);
  expect(readTranscriptModelOutput(path, CLAUDE_TOOLS)).toMatchObject({ waitingOn: "tool", openTools: 1 });
});

test("a missing transcript says nothing", () => {
  expect(
    readTranscriptModelOutput("/tmp/seatd-model-output-missing/none.jsonl", CLAUDE_TOOLS),
  ).toBeUndefined();
});
