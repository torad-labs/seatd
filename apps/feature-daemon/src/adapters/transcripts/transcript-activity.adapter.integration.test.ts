import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import type { ActivityRecordRules } from "#kernel/activity-record.ts";
import { readTranscriptActivity } from "./transcript-activity.adapter.ts";

const SAMPLES = 100;
const MAX_SEQUENCE_LENGTH = 19;
const GENERATOR_MULTIPLIER = 16_807;
const GENERATOR_MODULUS = 2_147_483_647;
const LARGE_RECORD_BYTES = 300_000;
const EVENTS = ["begin", "end", "tool", "metadata"];
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});
const rules: ActivityRecordRules = {
  timestamp: "when",
  rules: [
    { state: "working", match: { event: "begin" } },
    { state: "idle", match: { event: "end", phase: "turn" } },
  ],
};
const at = "2026-11-09T20:00:00.000Z";
const line = (event: string): string => JSON.stringify({ when: at, event, phase: "turn" });
function pathOf(): string {
  const dir = mkdtempSync("/tmp/seatd-activity-records-");
  dirs.push(dir);
  return `${dir}/turns.jsonl`;
}

test("generated lifecycle sequences agree with the last matching event, not user content or intermediate output", async () => {
  const path = pathOf();
  let seed = 47;
  for (let sample = 0; sample < SAMPLES; sample += 1) {
    const entries: string[] = [];
    let expected: "working" | "idle" | undefined;
    for (let index = 0; index <= sample % MAX_SEQUENCE_LENGTH; index += 1) {
      seed = (seed * GENERATOR_MULTIPLIER) % GENERATOR_MODULUS;
      const event = EVENTS[seed % EVENTS.length] ?? "metadata";
      entries.push(line(event));
      if (event === "begin") {
        expected = "working";
      }
      if (event === "end") {
        expected = "idle";
      }
      entries.push(JSON.stringify({ text: { event: "end", phase: "turn" }, quoted: line("end") }));
    }
    await Bun.write(path, `${entries.join("\n")}\n`);
    expect(readTranscriptActivity(path, rules)?.state).toBe(expected);
  }
});

test("a partial, malformed or untimestamped newer record cannot resurrect an older idle event", async () => {
  const path = pathOf();
  for (const suffix of ['{"event":"begin"', "not-json\n", '{"event":"begin"}\n', "null\n"]) {
    await Bun.write(path, `${line("end")}\n${suffix}`);
    expect(readTranscriptActivity(path, rules)).toBeUndefined();
  }
  await Bun.write(path, `${line("end")}\n${JSON.stringify({ event: "begin", when: "invalid" })}\n`);
  expect(readTranscriptActivity(path, rules)).toBeUndefined();
});

test("missing files and lifecycle evidence beyond the bounded tail remain uncertain", async () => {
  const path = pathOf();
  expect(readTranscriptActivity(path, rules)).toBeUndefined();
  await Bun.write(path, `${line("end")}\n${JSON.stringify({ text: "x".repeat(LARGE_RECORD_BYTES) })}\n`);
  expect(readTranscriptActivity(path, rules)).toBeUndefined();
  await Bun.write(
    path,
    `${line("end")}\n${JSON.stringify({ text: "x".repeat(LARGE_RECORD_BYTES) })}\n${line("begin")}\n`,
  );
  expect(readTranscriptActivity(path, rules)).toEqual({ state: "working", at: Date.parse(at) });
});
