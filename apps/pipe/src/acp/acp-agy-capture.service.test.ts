import { expect, test } from "bun:test";
import { AGY_CAPTURE, AGY_CAPTURE_OPS, type CaptureLine } from "./_acp-agy-capture.ts";
import { runQuietModel } from "./_acp-session-quiet-model.ts";

/*
 * What a real `agy` sends, kept from one capture (`_acp-agy-capture.ts`), and the models tied to it: the law they draw
 * from holds in the capture, and the capture's own order, played through the real translator as the quiet model plays
 * any order, keeps every invariant that model checks.
 */

/**
 * The shortest time, across every capture, from the driver's last chunk of a reply to its step read from the
 * transcript.
 */
const LEAST_LAG_MS = 83;

function isReplyStep(line: CaptureLine): boolean {
  return line.channel === "transcript" && line.kind === "PLANNER_RESPONSE" && line.text !== undefined;
}

/**
 * How long after the driver streamed the whole of `step`'s text the step was read; not a number if the driver never
 * did.
 */
function lagOf(capture: readonly CaptureLine[], step: CaptureLine): number {
  const chunks = capture.filter(
    (line) => line.channel === "driver" && line.kind === "agent_message_chunk" && line.at <= step.at,
  );
  let streamed = "";
  let lag = Number.NaN;
  for (const line of chunks) {
    streamed += line.text ?? "";
    if (Number.isNaN(lag) && streamed.endsWith(step.text ?? "")) {
      lag = step.at - line.at;
    }
  }
  return lag;
}

function lagsOf(capture: readonly CaptureLine[]): readonly number[] {
  return capture.filter(isReplyStep).map((step) => lagOf(capture, step));
}

test("in the capture, the driver streamed each reply whole before its step was read, never sooner than the shortest lag seen, and streamed no text twice", () => {
  const lags = lagsOf(AGY_CAPTURE);
  const chunks = AGY_CAPTURE.filter(
    (line) => line.channel === "driver" && line.kind === "agent_message_chunk",
  );
  const steps = AGY_CAPTURE.filter(isReplyStep);

  expect(lags).toEqual([LEAST_LAG_MS, expect.any(Number)]);
  expect(lags.every((lag) => lag >= LEAST_LAG_MS)).toBe(true);
  expect(chunks.map((line) => line.text)).toEqual(steps.map((line) => line.text));
});

test("the capture's order, played through the translator as the quiet model plays any order, keeps every invariant", async () => {
  const found = await runQuietModel(AGY_CAPTURE_OPS);
  expect(found.broken).toEqual([]);
  expect(found.reached.has("texts said")).toBe(true);
});
