import { expect, test } from "bun:test";
import { SHUTDOWN_DEADLINE_MS } from "../apps/feature-daemon/src/features/daemon/daemon.types.ts";
import { withDaemon } from "./bench-fleet-daemon.ts";

const STAND_IN = Bun.fileURLToPath(new URL("./_bench-fleet-stand-in.ts", import.meta.url));
const GRACE_MS = 400;
const STARTUP_MS = 1500;
const PID_NAMED = /pid (?<pid>\d+)/u;
const ENDED_ONE_WAY_OR_THE_OTHER = /published no host token|did not exit within its/u;

function measureNothing(): Promise<string> {
  return Promise.resolve("measured");
}

function standIn(behavior: "deaf" | "silent" | "stuck" | "dies"): readonly string[] {
  return [process.execPath, "--no-env-file", STAND_IN, behavior];
}

async function failureOf(run: Promise<unknown>): Promise<Error> {
  const failure = await run.then(
    () => undefined,
    (error: unknown) => error,
  );
  if (!(failure instanceof Error)) {
    throw new Error("the run was expected to fail and did not");
  }
  return failure;
}

/** The pid the failure names, for the proof that the process it names is gone. */
function namedPid(failure: Error): number {
  return Number(PID_NAMED.exec(failure.message)?.groups?.pid);
}

function isGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ESRCH";
  }
}

test("a daemon that ignores TERM is killed after its grace, the run fails naming it, and the process is gone", async () => {
  const { signal } = new AbortController();
  const failure = await failureOf(
    withDaemon(signal, measureNothing, { program: standIn("deaf"), exitGraceMs: GRACE_MS }),
  );
  expect(failure.message).toContain(`did not exit within its ${SHUTDOWN_DEADLINE_MS} ms shutdown deadline`);
  expect(failure.message).toContain("ended by SIGKILL");
  expect(isGone(namedPid(failure))).toBe(true);
});

test("a measurement that failed stays the cause when the daemon also would not stop", async () => {
  const { signal } = new AbortController();
  const measure = (): Promise<string> => Promise.reject(new Error("measured badly"));
  const failure = await failureOf(
    withDaemon(signal, measure, { program: standIn("deaf"), exitGraceMs: GRACE_MS }),
  );
  expect(failure.message).toContain("did not exit within its");
  expect(failure.cause).toMatchObject({ message: "measured badly" });
  expect(isGone(namedPid(failure))).toBe(true);
});

test("a daemon that never publishes its host token fails the start naming the wait, and the process is gone", async () => {
  const { signal } = new AbortController();
  const failure = await failureOf(
    withDaemon(signal, measureNothing, { program: standIn("silent"), startupMs: STARTUP_MS }),
  );
  expect(failure.message).toContain(`published no host token in ${STARTUP_MS} ms`);
  expect(isGone(namedPid(failure))).toBe(true);
});

test("a daemon that neither starts nor stops fails the start, is killed, and leaves no process", async () => {
  const { signal } = new AbortController();
  const failure = await failureOf(
    withDaemon(signal, measureNothing, {
      program: standIn("stuck"),
      startupMs: STARTUP_MS,
      exitGraceMs: GRACE_MS,
    }),
  );
  // One that had not yet set its TERM handler when the start gave up ends on the TERM; one that had is killed.
  expect(failure.message).toMatch(ENDED_ONE_WAY_OR_THE_OTHER);
  expect(isGone(namedPid(failure))).toBe(true);
});

test("a daemon that exits during its start fails the start with how it ended", async () => {
  const { signal } = new AbortController();
  const failure = await failureOf(withDaemon(signal, measureNothing, { program: standIn("dies") }));
  expect(failure.message).toBe("Private daemon exited during startup: 3");
});
