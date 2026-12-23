import { expect, test } from "bun:test";
import type { PipeEventBody } from "@seatd/protocol/pipe-events";
import { pipeEventsOf } from "../stream-v2/pipe-legacy-events.service.ts";
import { type ManualPipeTimer, manualPipeTimer } from "./_manual-pipe-timer.ts";
import { type FakeCapturedChild, fakeCapturedChild } from "./_pipe-fake-captured-child.ts";
import { ChildCapture } from "./pipe-child-capture.adapter.ts";
import { DEFAULT_DRAIN_GRACE_MS } from "./pipe-open-turn.service.ts";
import { ProgramEnded } from "./pipe-relay-framing.policy.ts";
import { readStreamWithDrain } from "./pipe-stream-drain.service.ts";

/*
 * What the launcher keeps of a child's output after the child has died, on a clock the test moves. The child's pipes
 * and its end are the test's; the capture, the launcher's own read loop over it and the clock port are the product's.
 * Time passes only when the test moves the clock, so how long a machine takes decides nothing.
 * The fake pipes cannot show a loss that depends on how a real pipe cuts its bytes, nor on a real clock: the integration
 * tests of the real launcher (`pipe-events-*.integration.test.ts`) hold those, and are not redundant with this file.
 */

const DECODER = new TextDecoder();
const STEP_MS = 50;
const LONG_AFTER_MS: number = DEFAULT_DRAIN_GRACE_MS * 10;
// One tick of silence past the grace confirms it, and one more is the room the test leaves.
const PAST_THE_GRACE_MS = 200;
const CLEAN_EXIT = { code: 0, signal: undefined } as const;

interface Scene {
  readonly timer: ManualPipeTimer;
  readonly child: FakeCapturedChild;
  readonly capture: ChildCapture;
  readonly published: PipeEventBody[];
  /** Ends once stderr's pump has ended, or says why it did not. */
  readonly stderrPumped: Promise<void>;
}

function sceneOf(): Scene {
  const timer = manualPipeTimer();
  const published: PipeEventBody[] = [];
  const observe = pipeEventsOf((body) => {
    published.push(body);
  });
  const child = fakeCapturedChild();
  const run = { pending: new Set<ChildCapture>(), timer };
  const capture = new ChildCapture(run, child.process, false, [observe(1, child.process.pid)]);
  // The launcher pumps stderr to its caller as it does stdout; this caller always takes it.
  const stderrPumped = readStreamWithDrain(capture.output("stderr"), {
    onChunk: (): Promise<void> => Promise.resolve(),
  });
  return { timer, child, capture, published, stderrPumped };
}

/** Lets every promise that can settle settle, with no clock moved. */
function settle(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

async function pass(timer: ManualPipeTimer, milliseconds: number): Promise<void> {
  for (let passed = 0; passed < milliseconds; passed += STEP_MS) {
    timer.advance(STEP_MS);
    await settle();
  }
}

interface Caller {
  readonly received: string[];
  /** What stopped the loop, if anything but the end of the pipe did. */
  readonly failures: unknown[];
  isDone(): boolean;
}

/** The launcher's own loop over a child's stdout, writing to a caller that takes each chunk once `reading` settles. */
function callerOf(capture: ChildCapture, reading: Promise<void>): Caller {
  const received: string[] = [];
  const failures: unknown[] = [];
  let isDone = false;
  const pumping = readStreamWithDrain(capture.output("stdout"), {
    onChunk: async (chunk: Uint8Array): Promise<void> => {
      await reading;
      received.push(DECODER.decode(chunk));
    },
  });
  void pumping.then(
    () => {
      isDone = true;
    },
    (error: unknown) => {
      failures.push(error);
    },
  );
  return { received, failures, isDone: (): boolean => isDone };
}

function incompleteStreams(published: readonly PipeEventBody[]): string[] {
  return published.flatMap((body) => {
    if (body.kind === "incomplete") {
      return [body.stream];
    }
    return [];
  });
}

test("a caller that reads late receives every byte the child wrote before it died, however far the clock moves after the death", async () => {
  const { timer, child, capture, published } = sceneOf();
  const reading = Promise.withResolvers<void>();
  const caller = callerOf(capture, reading.promise);
  for (const text of ["one;", "two;", "three;"]) {
    child.stdout.write(text);
  }
  child.stdout.close();
  child.stderr.close();
  await settle();
  capture.died(CLEAN_EXIT);
  await pass(timer, LONG_AFTER_MS);
  expect(caller.isDone()).toBe(false);
  reading.resolve();
  await settle();
  expect(caller.received.join("")).toBe("one;two;three;");
  expect(caller.isDone()).toBe(true);
  expect(incompleteStreams(published)).toEqual([]);
  expect(published.at(-1)).toMatchObject({ kind: "exited", code: 0 });
  expect(caller.failures).toEqual([]);
  expect(timer.pending()).toBe(0);
});

test("a descendant that keeps a pipe open is cut once the silent reads after the child's death add up to the grace, not before, and the cut is reported", async () => {
  const { timer, child, capture, published } = sceneOf();
  const caller = callerOf(capture, Promise.resolve());
  child.stderr.close();
  // A child that is alive is never given up on, however silent its pipe.
  await pass(timer, LONG_AFTER_MS);
  expect(caller.isDone()).toBe(false);
  capture.died(CLEAN_EXIT);
  await pass(timer, DEFAULT_DRAIN_GRACE_MS);
  expect(caller.isDone()).toBe(false);
  expect(incompleteStreams(published)).toEqual([]);
  await pass(timer, PAST_THE_GRACE_MS);
  expect(caller.isDone()).toBe(true);
  expect(incompleteStreams(published)).toEqual(["stdout"]);
  expect(published.at(-1)).toMatchObject({ kind: "exited", code: 0 });
  expect(caller.failures).toEqual([]);
  expect(timer.pending()).toBe(0);
});

test("a launcher held in a write to a late caller counts none of the grace, which only silent reads after the death spend", async () => {
  const { timer, child, capture, published } = sceneOf();
  const reading = Promise.withResolvers<void>();
  const caller = callerOf(capture, reading.promise);
  child.stdout.write("held;");
  child.stderr.close();
  await settle();
  capture.died(CLEAN_EXIT);
  await pass(timer, LONG_AFTER_MS);
  reading.resolve();
  await settle();
  expect(caller.received).toEqual(["held;"]);
  // The descendant still holds the pipe, silent. The grace starts now, with the launcher reading again.
  await pass(timer, DEFAULT_DRAIN_GRACE_MS);
  expect(caller.isDone()).toBe(false);
  await pass(timer, PAST_THE_GRACE_MS);
  expect(caller.isDone()).toBe(true);
  expect(incompleteStreams(published)).toEqual(["stdout"]);
  expect(caller.failures).toEqual([]);
  expect(timer.pending()).toBe(0);
});

test("a write refused as the child ends leaves what is known of its input whole, and any other failed write does not", async () => {
  const failing = [new ProgramEnded("the program has ended"), new Error("EPIPE")];
  const reports = await Promise.all(
    failing.map(async (failure) => {
      const { capture, published } = sceneOf();
      const input = capture.input({
        write: (): Promise<void> => Promise.reject(failure),
        end: (): Promise<void> => Promise.resolve(),
      });
      const heard = await Promise.resolve(input.write(new Uint8Array(1))).catch((error: unknown) => error);
      expect(heard).toBe(failure);
      return published.filter((body) => body.kind === "incomplete");
    }),
  );
  expect(reports).toEqual([[], [{ kind: "incomplete", child: 1, stream: "stdin" }]]);
});

test("a child that ends with its pipes at their end leaves no timer of the capture's waiting", async () => {
  const { timer, child, capture, published } = sceneOf();
  const caller = callerOf(capture, Promise.resolve());
  child.stdout.write("whole;");
  child.stdout.close();
  child.stderr.close();
  await settle();
  capture.died(CLEAN_EXIT);
  await settle();
  expect(caller.received).toEqual(["whole;"]);
  expect(published.at(-1)).toMatchObject({ kind: "exited", code: 0 });
  expect(timer.pending()).toBe(0);
});

test("a pipe that breaks while the launcher waits on it after the death is reported to the loop and leaves only the stdin deadline waiting", async () => {
  const { timer, child, capture } = sceneOf();
  const caller = callerOf(capture, Promise.resolve());
  child.stderr.close();
  await settle();
  capture.died(CLEAN_EXIT);
  await pass(timer, STEP_MS);
  const broken = new Error("the pipe broke");
  child.stdout.fail(broken);
  await settle();
  expect(caller.failures).toEqual([broken]);
  // The tick the read was waiting on is cancelled; what is left is the deadline the death set for a stdin write.
  expect(timer.pending()).toBe(1);
  await pass(timer, DEFAULT_DRAIN_GRACE_MS);
  expect(timer.pending()).toBe(0);
});
