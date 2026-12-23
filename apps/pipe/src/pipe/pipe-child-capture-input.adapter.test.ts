import { expect, test } from "bun:test";
import type { PipeEventBody } from "@seatd/protocol/pipe-events";
import { pipeEventsOf } from "../stream-v2/pipe-legacy-events.service.ts";
import { manualPipeTimer } from "./_manual-pipe-timer.ts";
import { fakeCapturedChild } from "./_pipe-fake-captured-child.ts";
import { ChildCapture } from "./pipe-child-capture.adapter.ts";
import { DEFAULT_DRAIN_GRACE_MS } from "./pipe-open-turn.service.ts";

/*
 * What the launcher reports of the bytes it writes to a child's input. A write that reached a living child is
 * reported as data; one that resolved after the child was already gone (Bun closes a child's stdin when it exits, and
 * a write then reaches no one) is never reported as data, and the stream is said to be incomplete instead.
 */

const BYTES = new TextEncoder().encode("hello");

/** The events one write of `BYTES` to the child's input made, the child being as `exitCode` says. */
async function eventsOfWriteTo(exitCode: number | null): Promise<readonly PipeEventBody[]> {
  const published: PipeEventBody[] = [];
  const run = { pending: new Set<ChildCapture>(), timer: manualPipeTimer() };
  const proc = { ...fakeCapturedChild().process, exitCode };
  const observe = pipeEventsOf((body) => {
    published.push(body);
  });
  const capture = new ChildCapture(run, proc, false, [observe(1, proc.pid)]);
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

test("an expired write cannot add bytes or another exit after the next child takes over", async () => {
  const published: PipeEventBody[] = [];
  const observe = pipeEventsOf((body) => {
    published.push(body);
  });
  const timer = manualPipeTimer();
  const run = { pending: new Set<ChildCapture>(), timer };
  const start = (generation: number): ChildCapture => {
    const child = fakeCapturedChild();
    child.stdout.close();
    child.stderr.close();
    return new ChildCapture(run, child.process, false, [observe(generation, child.process.pid)]);
  };
  const first = start(1);
  const pending = Promise.withResolvers<void>();
  const write = first.input({ write: () => pending.promise, end: () => undefined }).write(BYTES);
  await Promise.all([Array.fromAsync(first.output("stdout")), Array.fromAsync(first.output("stderr"))]);
  first.died({ code: undefined, signal: "SIGTERM" });
  expect(published.map((event) => event.kind)).toEqual(["started"]);
  timer.advance(DEFAULT_DRAIN_GRACE_MS);
  await first.finish();
  const next = start(2);
  pending.resolve();
  await write;
  first.died({ code: 1, signal: undefined });
  await next.input({ write: () => Promise.resolve(), end: () => undefined }).write(BYTES);
  await Promise.all([Array.fromAsync(next.output("stdout")), Array.fromAsync(next.output("stderr"))]);
  next.died({ code: 0, signal: undefined });
  await next.finish();
  expect(published).toMatchObject([
    { kind: "started", child: 1 },
    { kind: "incomplete", child: 1, stream: "stdin" },
    { kind: "exited", child: 1, signal: "SIGTERM", code: null },
    { kind: "started", child: 2 },
    { kind: "data", child: 2, stream: "stdin", base64: BYTES.toBase64() },
    { kind: "exited", child: 2, signal: null, code: 0 },
  ]);
  expect(timer.pending()).toBe(0);
});
