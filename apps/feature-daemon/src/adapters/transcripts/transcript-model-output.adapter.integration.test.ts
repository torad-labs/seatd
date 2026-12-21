import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import type { TranscriptModelAsk } from "./seat-reader.types.ts";
import { readTranscriptModelOutput } from "./transcript-model-output.adapter.ts";

/*
 * What a seat's transcript says of its model's output, read from real files with Claude Code's own record shapes and
 * its profile's rules: when the model's silence began, by the records' own times, and whether the turn waits on the
 * model or on a tool at work. A program's own records, such as a retried request to the model's API, never move the
 * silence's start; what the bounded tail cannot say is bounded or unknown, never a guess.
 */

const BASE_MS = 1_797_822_000_000;
const SECOND_MS = 1000;
const LARGE_RECORD_BYTES = 300_000;
/** A record larger than the read reaches back, so the newest message cannot be taken in. */
const BEYOND_REACH_BYTES = 4_400_000;
/** Enough of a record to be cut inside it. */
const PARTIAL_BYTES = 40;
/** The message the assistant records of one turn belong to, as Claude Code stamps each of them. */
const MESSAGE = "msg_01";
const EARLIER_MESSAGE = "msg_00";
const PROMPT_AT = 1;
const TOOL_AT = 2;
const RESULT_AT = 3;
const LATER_TOOL_AT = 4;
const FIRST_RETRY_AT = 10;
const SECOND_RETRY_AT = 20;
const THIRD_RETRY_AT = 40;
const FOURTH_RETRY_AT = 80;
const RETRY_AT = [FIRST_RETRY_AT, SECOND_RETRY_AT, THIRD_RETRY_AT, FOURTH_RETRY_AT] as const;
const LAST_RETRY_AT = 90;
const RETRY_IN_MS = 512;
const OVERLOADED_STATUS = 529;
const MAX_RETRIES = 10;
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Claude Code's profile's rules (`status.transcript` in default-profiles.json). */
const CLAUDE_MODEL: TranscriptModelAsk = {
  timestamp: "timestamp",
  model: {
    since: [
      { isProgress: false, match: { type: "assistant", isApiErrorMessage: true } },
      { isProgress: true, match: { type: "assistant" } },
      { isProgress: true, match: { type: "user" } },
    ],
    tools: {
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
      inMessage: [{ match: { type: "assistant" }, field: "message.id" }],
    },
  },
};

const msAt = (seconds: number): number => BASE_MS + seconds * SECOND_MS;
const timestamp = (seconds: number): string => new Date(msAt(seconds)).toISOString();
const prompt = (at: number): string =>
  JSON.stringify({ type: "user", message: { role: "user", content: "build it" }, timestamp: timestamp(at) });
const toolUse = (id: string, at: number, command = "", message = MESSAGE): string =>
  JSON.stringify({
    type: "assistant",
    message: {
      id: message,
      content: [
        { type: "text", text: "running" },
        { type: "tool_use", id, name: "Bash", input: { command } },
      ],
    },
    timestamp: timestamp(at),
  });
const toolResult = (id: string, at: number): string =>
  `{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":${JSON.stringify(id)},"content":"ok"}]},"timestamp":"${timestamp(at)}"}`;
const answer = (at: number, message = MESSAGE): string =>
  JSON.stringify({
    type: "assistant",
    message: { id: message, content: [{ type: "text", text: "done" }] },
    isApiErrorMessage: false,
    timestamp: timestamp(at),
  });
/** Claude Code's record of one retried request to the model's API. */
const retry = (at: number, message = "Overloaded"): string =>
  JSON.stringify({
    type: "system",
    subtype: "api_error",
    level: "error",
    error: { message, status: OVERLOADED_STATUS },
    retryInMs: RETRY_IN_MS,
    retryAttempt: 1,
    maxRetries: MAX_RETRIES,
    timestamp: timestamp(at),
  });
/** Claude Code's message for a request the model's API failed, written as the assistant's. */
const apiError = (at: number): string =>
  JSON.stringify({
    type: "assistant",
    message: { model: "<synthetic>", content: [{ type: "text", text: "API Error: 529" }] },
    error: "unknown",
    isApiErrorMessage: true,
    timestamp: timestamp(at),
  });
const quotedToolUse = (at: number): string =>
  JSON.stringify({
    type: "user",
    message: { content: JSON.stringify({ type: "tool_use", id: "quoted" }) },
    timestamp: timestamp(at),
  });
const undated = JSON.stringify({ type: "custom-title", customTitle: "a title" });

async function transcript(lines: readonly string[], ending = "\n"): Promise<string> {
  const dir = mkdtempSync("/tmp/seatd-model-output-");
  dirs.push(dir);
  const path = `${dir}/session.jsonl`;
  await Bun.write(path, `${lines.join("\n")}${ending}`);
  return path;
}

test("a tool the assistant started and no result ended is a tool at work, silent since the model last wrote", async () => {
  const path = await transcript([
    prompt(PROMPT_AT),
    toolUse("t1", TOOL_AT),
    toolResult("t1", RESULT_AT),
    toolUse("t2", LATER_TOOL_AT),
  ]);
  expect(readTranscriptModelOutput(path, CLAUDE_MODEL)).toEqual({
    since: msAt(LATER_TOOL_AT),
    waitingOn: "tool",
    openTools: 1,
  });
});

test("a prompt or a tool's result leaves the model owing the next output, from that record's time", async () => {
  for (const [lines, since] of [
    [[prompt(PROMPT_AT)], PROMPT_AT],
    [[prompt(PROMPT_AT), toolUse("t1", TOOL_AT), toolResult("t1", RESULT_AT)], RESULT_AT],
    [[prompt(PROMPT_AT), answer(TOOL_AT), quotedToolUse(RESULT_AT)], RESULT_AT],
  ] as const) {
    const path = await transcript(lines);
    expect(readTranscriptModelOutput(path, CLAUDE_MODEL)).toEqual({
      since: msAt(since),
      waitingOn: "model",
      openTools: 0,
    });
  }
});

test("a seat retrying its request to the model is silent since the model last wrote, however its file grows", async () => {
  const path = await transcript([
    prompt(PROMPT_AT),
    toolUse("t1", TOOL_AT),
    toolResult("t1", RESULT_AT),
    ...RETRY_AT.map((at) => retry(at)),
    apiError(LAST_RETRY_AT),
  ]);
  expect(readTranscriptModelOutput(path, CLAUDE_MODEL)).toEqual({
    since: msAt(RESULT_AT),
    waitingOn: "model",
    openTools: 0,
  });
});

test("records are compared by their own times, not by where the program wrote them", async () => {
  const path = await transcript([
    prompt(PROMPT_AT),
    answer(LATER_TOOL_AT),
    toolResult("never-opened", TOOL_AT),
  ]);
  expect(readTranscriptModelOutput(path, CLAUDE_MODEL)).toMatchObject({ since: msAt(LATER_TOOL_AT) });
});

test("a retry loop longer than the tail holds is silent at least since the tail's oldest record", async () => {
  const [first, second, third] = RETRY_AT;
  const path = await transcript([
    prompt(PROMPT_AT),
    answer(TOOL_AT),
    retry(first, "x".repeat(LARGE_RECORD_BYTES)),
    retry(second),
    retry(third),
  ]);
  // The silence is bounded by the tail; who the turn waits on comes from the wider read, which reaches the one message.
  expect(readTranscriptModelOutput(path, CLAUDE_MODEL)).toEqual({
    since: msAt(second),
    waitingOn: "model",
    openTools: 0,
  });
});

test("a cut tail that holds a tool's records still says who the turn waits on", async () => {
  const path = await transcript([
    toolUse("old", PROMPT_AT),
    retry(TOOL_AT, "x".repeat(LARGE_RECORD_BYTES)),
    toolUse("t1", LATER_TOOL_AT),
  ]);
  expect(readTranscriptModelOutput(path, CLAUDE_MODEL)).toEqual({
    since: msAt(LATER_TOOL_AT),
    waitingOn: "tool",
    openTools: 1,
  });
});

test("a cut tail that shows only the end of one of several tool uses reads the rest of its message", async () => {
  const path = await transcript([
    answer(PROMPT_AT, EARLIER_MESSAGE),
    toolUse("a", PROMPT_AT),
    toolUse("b", PROMPT_AT),
    toolUse("c", PROMPT_AT),
    retry(TOOL_AT, "x".repeat(LARGE_RECORD_BYTES)),
    toolResult("a", RESULT_AT),
  ]);
  expect(readTranscriptModelOutput(path, CLAUDE_MODEL)).toEqual({
    since: msAt(RESULT_AT),
    waitingOn: "tool",
    openTools: 2,
  });
});

test("a tool use of an earlier message that never ended is still a tool at work, never the model", async () => {
  const path = await transcript([
    toolUse("stranded", PROMPT_AT, "", EARLIER_MESSAGE),
    answer(TOOL_AT, EARLIER_MESSAGE),
    retry(TOOL_AT, "x".repeat(LARGE_RECORD_BYTES)),
    toolUse("a", RESULT_AT),
    toolResult("a", LATER_TOOL_AT),
  ]);
  expect(readTranscriptModelOutput(path, CLAUDE_MODEL)).toEqual({
    since: msAt(LATER_TOOL_AT),
    waitingOn: "tool",
    openTools: 1,
  });
});

test("a cut tail that holds its newest message whole, every tool use ended, says the model is waited on", async () => {
  const path = await transcript([
    retry(PROMPT_AT, "x".repeat(LARGE_RECORD_BYTES)),
    answer(PROMPT_AT, EARLIER_MESSAGE),
    toolUse("a", TOOL_AT),
    toolUse("b", TOOL_AT),
    toolResult("b", RESULT_AT),
    toolResult("a", LATER_TOOL_AT),
  ]);
  expect(readTranscriptModelOutput(path, CLAUDE_MODEL)).toEqual({
    since: msAt(LATER_TOOL_AT),
    waitingOn: "model",
    openTools: 0,
  });
});

test("a newest message further back than the read reaches leaves who the turn waits on unknown", async () => {
  const path = await transcript([
    answer(PROMPT_AT, EARLIER_MESSAGE),
    toolUse("a", PROMPT_AT),
    retry(TOOL_AT, "x".repeat(BEYOND_REACH_BYTES)),
    toolResult("a", RESULT_AT),
  ]);
  expect(readTranscriptModelOutput(path, CLAUDE_MODEL)).toEqual({
    since: msAt(RESULT_AT),
    waitingOn: "unknown",
    openTools: undefined,
  });
});

test("a program whose records do not name their message, in a file past the reach, says nothing of who waits", async () => {
  const path = await transcript([
    answer(PROMPT_AT, EARLIER_MESSAGE),
    toolUse("a", PROMPT_AT),
    retry(TOOL_AT, "x".repeat(BEYOND_REACH_BYTES)),
    toolResult("a", RESULT_AT),
  ]);
  const { inMessage, ...tools } = CLAUDE_MODEL.model.tools;
  expect(
    readTranscriptModelOutput(path, { ...CLAUDE_MODEL, model: { ...CLAUDE_MODEL.model, tools } }),
  ).toEqual({ since: msAt(RESULT_AT), waitingOn: "unknown", openTools: undefined });
});

test("a record still being written is left for the next read", async () => {
  const path = await transcript([prompt(PROMPT_AT), toolUse("t1", TOOL_AT).slice(0, PARTIAL_BYTES)], "");
  expect(readTranscriptModelOutput(path, CLAUDE_MODEL)).toEqual({
    since: msAt(PROMPT_AT),
    waitingOn: "model",
    openTools: 0,
  });
});

test("a transcript with no dated record, or none at all, says nothing", async () => {
  expect(readTranscriptModelOutput(await transcript([undated]), CLAUDE_MODEL)).toBeUndefined();
  expect(
    readTranscriptModelOutput("/tmp/seatd-model-output-missing/none.jsonl", CLAUDE_MODEL),
  ).toBeUndefined();
});
