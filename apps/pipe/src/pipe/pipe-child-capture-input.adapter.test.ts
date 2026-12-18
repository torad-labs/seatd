import { expect, test } from "bun:test";
import type { PipeEventBody } from "@seatd/protocol/pipe-events";
import { manualPipeTimer } from "./_manual-pipe-timer.ts";
import { fakeCapturedChild } from "./_pipe-fake-captured-child.ts";
import { ChildCapture } from "./pipe-child-capture.adapter.ts";

/*
 * What the launcher reports of the bytes it writes to a child's input. A write that reached a living child is
 * reported as data; one that resolved after the child was already gone (Bun closes a child's stdin when it exits, and
 * a write then reaches no one) is never reported as data, and the stream is said to be incomplete instead.
 */

const BYTES = new TextEncoder().encode("hello");

/** The events one write of `BYTES` to the child's input made, the child being as `exitCode` says. */
async function eventsOfWriteTo(exitCode: number | null): Promise<readonly PipeEventBody[]> {
  const published: PipeEventBody[] = [];
  const run = {
    signals: new Map<string, number>(),
    publish: (body: PipeEventBody): void => {
      published.push(body);
    },
    pending: new Set<ChildCapture>(),
    timer: manualPipeTimer(),
    generation: 0,
  };
  const capture = new ChildCapture(run, { ...fakeCapturedChild().process, exitCode }, false);
  const input = capture.input({ write: (): Promise<void> => Promise.resolve(), end: (): void => undefined });
  await input.write(BYTES);
  return published.filter((body) => "stream" in body && body.stream === "stdin");
}

test("a write that reached a living child is reported as its stdin data", async () => {
  expect(await eventsOfWriteTo(null)).toEqual([
    { kind: "data", child: 1, stream: "stdin", base64: BYTES.toBase64() },
  ]);
});

test("a write that resolved after the child was already gone is reported as incomplete, never as data", async () => {
  expect(await eventsOfWriteTo(0)).toEqual([{ kind: "incomplete", child: 1, stream: "stdin" }]);
});
