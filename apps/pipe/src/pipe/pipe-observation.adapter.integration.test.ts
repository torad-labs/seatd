import { expect, test } from "bun:test";
import type { PipeEvent } from "@seatd/protocol/pipe-events";
import { realPathOf } from "../adapters/host-files/real-path.adapter.ts";
import { openPipeObservation } from "./pipe-observation.adapter.ts";
import { readStreamWithDrain } from "./pipe-stream-drain.service.ts";
import { SYSTEM_TIMER } from "./pipe-timer.service.ts";

const ENTRY = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
const FAILURE_EXIT = 7;
const SIGTERM = 15;
const BINARY = "AP+AAQ==";
const MEGABYTE = 1_048_576;

/** The first child waits for a byte. Registration and subscription use no time-based start guesses. */
test("a replacement cannot inherit a child's identity or the tail of its byte stream", async () => {
  const path = `${await realPathOf("/tmp")}/pipe-run-${crypto.randomUUID()}`;
  const observation = openPipeObservation(path, new Map([["SIGTERM", SIGTERM]]), SYSTEM_TIMER);
  const options = { cwd: "/tmp", env: {}, isRelayed: true, isStdoutRelayed: true };
  const first = observation.start(["/bin/cat"], options);
  const reader = Bun.spawn([process.execPath, ENTRY, "--subscribe", path], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
  });
  try {
    const wire = reader.stdout.getReader();
    const beginning = await wire.read();
    wire.releaseLock();
    if (beginning.done) {
      throw new Error("the observer did not receive the initial child event");
    }
    const tail = Array.fromAsync(reader.stdout);
    const bytes = Uint8Array.fromBase64(BINARY);
    await first.input?.write(bytes);
    await first.input?.end();
    expect(await Array.fromAsync(first.output ?? [])).toEqual([bytes]);
    expect((await first.exited).code).toBe(0);
    const second = observation.start(["/bin/sh", "-c", "printf final; exit 7"], options);
    expect(await Array.fromAsync(second.output ?? [])).toEqual([new TextEncoder().encode("final")]);
    expect((await second.exited).code).toBe(FAILURE_EXIT);
    await observation.close(FAILURE_EXIT);
    const events: PipeEvent[] = new TextDecoder()
      .decode(Bun.concatArrayBuffers([beginning.value, ...(await tail)]))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(await reader.exited).toBe(0);
    expect(events.filter((event) => event.kind !== "data")).toMatchObject([
      { kind: "started", child: 1, pid: first.pid },
      { kind: "exited", child: 1, code: 0 },
      { kind: "started", child: 2, pid: second.pid },
      { kind: "exited", child: 2, code: FAILURE_EXIT },
      { kind: "closed", code: FAILURE_EXIT },
    ]);
    expect(events.filter((event) => event.kind === "data")).toMatchObject([
      { child: 1, stream: "stdin", base64: bytes.toBase64() },
      { child: 1, stream: "stdout", base64: bytes.toBase64() },
      { child: 2, stream: "stdout", base64: btoa("final") },
    ]);
  } finally {
    reader.kill();
    first.signal("SIGTERM");
    await observation.close(undefined);
  }
});

test("a rejected replacement releases its unread stdout before rollback", async () => {
  const path = `${await realPathOf("/tmp")}/pipe-end-${crypto.randomUUID()}`;
  const observation = openPipeObservation(path, new Map([["SIGTERM", SIGTERM]]), SYSTEM_TIMER);
  const child = observation.start(["/bin/cat"], {
    cwd: "/tmp",
    env: {},
    isRelayed: true,
    isStdoutRelayed: true,
  });
  const reader = Bun.spawn([process.execPath, ENTRY, "--subscribe", path], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    const wire = reader.stdout.getReader();
    const first = await wire.read();
    wire.releaseLock();
    expect(first.done).toBe(false);
    const tail = Array.fromAsync(reader.stdout);
    // Intentionally never consume child.output: a terminal event must not claim complete data.
    await child.input?.write(new TextEncoder().encode("unread"));
    await child.input?.end();
    expect((await child.exited).code).toBe(0);
    child.abandonOutput?.();
    expect(await Array.fromAsync(child.output ?? [])).toEqual([]);
    const next = observation.start(["/bin/sh", "-c", "exit 0"], { cwd: "/tmp", env: {}, isRelayed: true });
    expect((await next.exited).code).toBe(0);
    await observation.close(0);
    expect(await reader.exited).toBe(2);
    const events: PipeEvent[] = new TextDecoder()
      .decode(Bun.concatArrayBuffers(await tail))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(events.filter((event) => event.kind !== "closed" && event.child === 1)).toMatchObject([
      { kind: "data", stream: "stdin" },
      { kind: "incomplete", stream: "stdout" },
      { kind: "exited", code: 0 },
    ]);
    expect(events.at(-1)).toMatchObject({ kind: "closed", code: 0 });
  } finally {
    reader.kill();
    child.signal("SIGTERM");
    await observation.close(undefined);
  }
});

test("a broken output consumer closes the source instead of stranding a writer", async () => {
  const path = `${await realPathOf("/tmp")}/pipe-write-${crypto.randomUUID()}`;
  const observation = openPipeObservation(path, new Map([["SIGTERM", SIGTERM]]), SYSTEM_TIMER);
  // An endless writer: an abandoned source without cancellation blocks it on a full pipe for good (the test times out),
  // so it can only end because the read end closed. A finite one could finish once Bun had read ahead.
  const child = observation.start(["/bin/dd", "if=/dev/zero", "bs=65536"], {
    cwd: "/tmp",
    env: {},
    isRelayed: true,
    isStdoutRelayed: true,
  });
  try {
    if (!child.output) {
      throw new Error("expected relayed stdout");
    }
    const pump = readStreamWithDrain(child.output, {
      onChunk: (): Promise<void> => Promise.reject(new Error("destination closed")),
    });
    // Not through `.rejects`, which can hang the run silently (oven-sh/bun#45365); remove when Bun > 1.4.5.
    const failure = await pump.then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect(failure).toMatchObject({ message: expect.stringContaining("destination closed") });
    const exit = await child.exited;
    expect(exit.signal === "SIGPIPE" || exit.code === 1).toBe(true);
  } finally {
    child.signal("SIGTERM");
    await observation.close(undefined);
  }
});

test("a write after the child exits reaches nobody, fails, and is never reported", async () => {
  const path = `${await realPathOf("/tmp")}/pipe-heir-${crypto.randomUUID()}`;
  const observation = openPipeObservation(path, new Map([["SIGTERM", SIGTERM]]), SYSTEM_TIMER);
  // Bun closes a child's stdin when the child exits, so even this descendant, which kept the pipe,
  // reads end-of-file. The write fails, as it does unobserved, and the stream must not show it.
  const child = observation.start(["/bin/sh", "-c", "exec 3<&0; cat <&3 & exit 0"], {
    cwd: "/tmp",
    env: {},
    isRelayed: true,
    isStdoutRelayed: true,
  });
  const reader = Bun.spawn([process.execPath, ENTRY, "--subscribe", path], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    // The subscriber is connected before the launcher is allowed to finish.
    const wire = reader.stdout.getReader();
    const first = await wire.read();
    wire.releaseLock();
    if (first.done) {
      throw new Error("the observer did not receive the initial child event");
    }
    const tail = Array.fromAsync(reader.stdout);
    expect((await child.exited).code).toBe(0);
    const write = Promise.resolve(child.input?.write(new TextEncoder().encode("late")));
    // Not through `.rejects`, which can hang the run silently (oven-sh/bun#45365); remove when Bun > 1.4.5.
    const failure = await write.then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toMatchObject({ message: "the program has ended" });
    expect(await Array.fromAsync(child.output ?? [])).toEqual([]);
    await observation.close(0);
    expect(await reader.exited).toBe(0);
    const events: PipeEvent[] = new TextDecoder()
      .decode(Bun.concatArrayBuffers([first.value, ...(await tail)]))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(events.map((event) => event.kind)).toEqual(["started", "exited", "closed"]);
  } finally {
    reader.kill();
    await observation.close(undefined);
  }
});

test("a write the child cannot take is reported as incomplete stdin and never as data", async () => {
  const path = `${await realPathOf("/tmp")}/pipe-shut-${crypto.randomUUID()}`;
  const observation = openPipeObservation(path, new Map([["SIGTERM", SIGTERM]]), SYSTEM_TIMER);
  const mark = `${path}-go`;
  // The child has closed its stdin and stays until the mark exists, so the write meets a living child.
  const program = `exec <&-; printf shut; while [ ! -e "${mark}" ]; do sleep 0.05; done`;
  const child = observation.start(["/bin/sh", "-c", program], {
    cwd: "/tmp",
    env: {},
    isRelayed: true,
    isStdoutRelayed: true,
  });
  const reader = Bun.spawn([process.execPath, ENTRY, "--subscribe", path], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    if (!child.output) {
      throw new Error("expected relayed stdout");
    }
    // The subscriber is connected before the launcher is allowed to finish.
    const wire = reader.stdout.getReader();
    const first = await wire.read();
    wire.releaseLock();
    if (first.done) {
      throw new Error("the observer did not receive the initial child event");
    }
    const tail = Array.fromAsync(reader.stdout);
    const output = child.output[Symbol.asyncIterator]();
    expect((await output.next()).value).toEqual(new TextEncoder().encode("shut"));
    // Not through `.rejects`, which can hang the run silently (oven-sh/bun#45365); remove when Bun > 1.4.5.
    const written = await Promise.resolve(child.input?.write(new TextEncoder().encode("lost"))).then(
      () => ({ isRefused: false }),
      (error: unknown) => ({ isRefused: true, error }),
    );
    expect(written).toMatchObject({ isRefused: true });
    await Bun.write(mark, "");
    expect((await output.next()).done).toBe(true);
    expect((await child.exited).code).toBe(0);
    await observation.close(0);
    expect(await reader.exited).toBe(2);
    const events: PipeEvent[] = new TextDecoder()
      .decode(Bun.concatArrayBuffers([first.value, ...(await tail)]))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(events.filter((event) => "stream" in event && event.stream === "stdin")).toMatchObject([
      { kind: "incomplete", child: 1 },
    ]);
  } finally {
    reader.kill();
    child.signal("SIGTERM");
    await observation.close(undefined);
    if (await Bun.file(mark).exists()) {
      await Bun.file(mark).delete();
    }
  }
});

test("a write still going when the child exits is reported as incomplete stdin, never as data", async () => {
  const path = `${await realPathOf("/tmp")}/pipe-cut-${crypto.randomUUID()}`;
  const observation = openPipeObservation(path, new Map([["SIGTERM", SIGTERM]]), SYSTEM_TIMER);
  // The child takes one byte and exits while far more than a pipe holds is still being written.
  const child = observation.start(["/bin/sh", "-c", "head -c 1 >/dev/null"], {
    cwd: "/tmp",
    env: {},
    isRelayed: true,
    isStdoutRelayed: true,
  });
  const reader = Bun.spawn([process.execPath, ENTRY, "--subscribe", path], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    const wire = reader.stdout.getReader();
    const first = await wire.read();
    wire.releaseLock();
    if (first.done) {
      throw new Error("the observer did not receive the initial child event");
    }
    const tail = Array.fromAsync(reader.stdout);
    // Whether the runtime resolves or rejects it, the stream must not claim the megabyte.
    await Promise.allSettled([child.input?.write(new Uint8Array(MEGABYTE))]);
    expect(await Array.fromAsync(child.output ?? [])).toEqual([]);
    expect((await child.exited).code).toBe(0);
    await observation.close(0);
    expect(await reader.exited).toBe(2);
    const events: PipeEvent[] = new TextDecoder()
      .decode(Bun.concatArrayBuffers([first.value, ...(await tail)]))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(events.filter((event) => "stream" in event && event.stream === "stdin")).toMatchObject([
      { kind: "incomplete", child: 1 },
    ]);
  } finally {
    reader.kill();
    child.signal("SIGTERM");
    await observation.close(undefined);
  }
});
