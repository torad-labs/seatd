import { expect, test } from "bun:test";
import { writeReadySync } from "../adapters/host-files/pipe-escape-handoff.adapter.ts";
import { hostSignals } from "../composition/platform.ts";
import { createPipeEscapeDeps } from "./pipe-escape.adapter.ts";
import type { PipeEscapeDeps } from "./pipe-escape.service.ts";
import { readyPidOf } from "./pipe-escape-handoff.policy.ts";

/*
 * Two builds of the launcher read each other's ready files: an install replaces the build under a running launcher,
 * so the run inside and the launcher outside may be of different builds. The ready file is the pid and a newline, as
 * every build writes it and every build's launcher reads it; the start of the run's life is in a file beside it that
 * a build before it never looks at. A ready file with no start beside it, an earlier build's, is read by the life the
 * pid names then. Real files, a real child, and the host's own signals.
 */

const SIGTERM_EXIT = 143;

/** What a read gave, failing the test when it gave nothing. */
function defined<Value>(value: Value | undefined): Value {
  if (value === undefined) {
    throw new Error("expected a run, read none");
  }
  return value;
}

function escapeDeps(): PipeEscapeDeps {
  return createPipeEscapeDeps({ isLinux: false, signals: hostSignals(), signalExit: () => SIGTERM_EXIT });
}

/** Runs `body` with an owner-only folder of its own as the hand-off folder, removed after. */
async function inFolder(body: (ready: string) => Promise<void>): Promise<void> {
  const folder = `/tmp/seatd-escape-ready-${crypto.randomUUID()}`;
  await Bun.spawn(["mkdir", "-m", "700", "--", folder]).exited;
  try {
    await body(`${folder}/ready`);
  } finally {
    await Bun.$`rm -rf ${folder}`.quiet();
  }
}

/** The names in the folder that holds `ready`, sorted. */
async function namesBeside(ready: string): Promise<string[]> {
  const folder = ready.slice(0, ready.lastIndexOf("/"));
  return (await Array.fromAsync(new Bun.Glob("*").scan({ cwd: folder }))).toSorted();
}

test("the ready file this build writes is the pid and a newline, which an earlier build's launcher reads", async () => {
  await inFolder(async (ready: string) => {
    const deps = escapeDeps();
    expect(deps.writeReady(ready, process.pid)).toBe(true);
    const text = await Bun.file(ready).text();
    expect(text).toBe(`${process.pid}\n`);
    // An earlier build's launcher reads the file with Number(), as readyPidOf still does.
    expect(Number(text.trim())).toBe(process.pid);
    expect(readyPidOf(text)).toBe(process.pid);
    expect(await namesBeside(ready)).toEqual(["ready", `ready.${process.pid}.start`]);
    const run = defined(deps.readyRun(ready));
    expect(run.start).toBeDefined();
    expect(deps.presenceOf(run)).toBe("alive");
    expect(hostSignals().lifeOf(process.pid)).toMatchObject({ kind: "known", value: { start: run.start } });
  });
});

test("an earlier build's ready file, its pid alone, names the life the pid has when it is read, and stops reach it", async () => {
  await inFolder(async (ready: string) => {
    await using child = Bun.spawn(["sleep", "600"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    expect(writeReadySync(ready, child.pid)).toBe(true);
    const deps = escapeDeps();
    const run = defined(deps.readyRun(ready));
    expect(run.pid).toBe(child.pid);
    expect(run.start).toBeDefined();
    expect(deps.presenceOf(run)).toBe("alive");
    deps.signalRun(run, "SIGTERM");
    await child.exited;
    expect(child.signalCode).toBe("SIGTERM");
    expect(deps.presenceOf(run)).toBe("gone");
  });
});

test("an earlier build's ready file whose run has ended names its pid alone, and that is gone", async () => {
  await inFolder(async (ready: string) => {
    const child = Bun.spawn(["sleep", "600"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    child.kill("SIGKILL");
    await child.exited;
    expect(writeReadySync(ready, child.pid)).toBe(true);
    const deps = escapeDeps();
    const run = defined(deps.readyRun(ready));
    expect(run).toEqual({ pid: child.pid });
    expect(deps.presenceOf(run)).toBe("gone");
  });
});
