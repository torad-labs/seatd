import { expect, test } from "bun:test";
import { createDrainTrigger, readStreamWithDrain, readWithTicks } from "./pipe-stream-drain.service.ts";

const DRAIN_GRACE_MS = 100;
const LOOP_HOLD_MS = 350;
const SILENT_TICKS = 12;
const TICK_MS = 100;

test("a consumer that fails closes the source, so a child still writing ends instead of blocking", async () => {
  // An endless writer: with the read end left open it blocks on a full pipe for good, so it can only end because the
  // read end closed. A finite one could finish on its own if Bun read far enough ahead of the consumer.
  const child = Bun.spawn(["/bin/dd", "if=/dev/zero", "bs=65536"], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  try {
    const pump = readStreamWithDrain(child.stdout, {
      onChunk: (): Promise<void> => Promise.reject(new Error("destination closed")),
    });
    // Not through `.rejects`, which can hang the run silently (oven-sh/bun#45365); remove when Bun > 1.4.5.
    const failure = await pump.then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect(failure).toMatchObject({ message: expect.stringContaining("destination closed") });
    // Whether the child ended is the signal. If the source were left open, dd would block on a full pipe and
    // this never returns, so the test fails as a hang, at the limit the run sets (30 s under the check's
    // `--timeout`, Bun's 5 s for a bare `bun test`), which is what tells a hang from honest work. How the
    // end is encoded (EPIPE exit 1, SIGPIPE, or another status on a loaded macOS runner) is not the behaviour.
    await child.exited;
  } finally {
    child.kill();
  }
});

test("after drain is triggered, input that arrived while the loop was held is still delivered", async () => {
  const child = Bun.spawn(["/bin/cat", "-u"], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  try {
    // Round-trip one byte before starting the grace, so neither pipe depends on process startup.
    const decoder = new TextDecoder();
    const reader = child.stdout.getReader();
    child.stdin.write("!");
    await child.stdin.flush();
    expect(decoder.decode((await reader.read()).value)).toBe("!");
    reader.releaseLock();

    const drain = createDrainTrigger();
    const received: string[] = [];
    const pump = readStreamWithDrain(child.stdout, {
      drain,
      onChunk: (chunk: Uint8Array): Promise<void> => {
        received.push(decoder.decode(chunk));
        child.kill();
        return Promise.resolve();
      },
    });
    drain.trigger(DRAIN_GRACE_MS);
    // Let the pending read arm its grace timer without leaving this I/O turn. Flush synchronously so
    // cat can echo while the loop is held, but Bun cannot deliver the echo until the grace has elapsed.
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    child.stdin.write("waiting");
    expect(child.stdin.flush()).toBeNumber();
    Bun.sleepSync(LOOP_HOLD_MS);
    await pump;
    expect(received.join("")).toBe("waiting");
  } finally {
    child.kill();
  }
});

test("a silent read waits across many ticks and still delivers its value or rejection", async () => {
  const timers: Array<() => void> = [];
  const after = (_ms: number, fire: () => void): (() => void) => {
    timers.push(fire);
    return (): void => {
      const index = timers.indexOf(fire);
      if (index !== -1) {
        timers.splice(index, 1);
      }
    };
  };
  const deferred = Promise.withResolvers<string>();
  const reading = readWithTicks(
    deferred.promise,
    { waitedMs: 0 },
    { graceMs: SILENT_TICKS * TICK_MS * 2, tickMs: TICK_MS, after },
  );
  for (let tick = 0; tick < SILENT_TICKS; tick += 1) {
    const fire = timers.shift();
    fire?.();
    await Bun.sleep(0);
  }
  deferred.resolve("late-value");
  expect(await reading).toEqual({ kind: "value", value: "late-value" });
  expect(timers).toHaveLength(0);

  const failing = Promise.withResolvers<string>();
  const failedRead = readWithTicks(
    failing.promise,
    { waitedMs: 0 },
    { graceMs: SILENT_TICKS * TICK_MS, tickMs: TICK_MS, after },
  );
  timers.shift()?.();
  await Bun.sleep(0);
  failing.reject(new Error("read failed"));
  // Not through `.rejects`, which can hang the run silently (oven-sh/bun#45365); remove when Bun > 1.4.5.
  const outcome = await failedRead.then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(outcome).toBeInstanceOf(Error);
  expect(outcome).toMatchObject({ message: "read failed" });
  expect(timers).toHaveLength(0);
});
