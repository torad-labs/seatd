import { expect, test } from "bun:test";
import { launcherWatchOf, watchParent } from "./acp-parent-watch.adapter.ts";

/*
 * A translator notices its launcher's death by the pid the system gives for its parent, and closes its session
 * within a bound. The reads of that pid are given here; that Bun reads it anew each time is checked on Linux and
 * macOS by the packaged scenario that kills a launcher (`acp-stop-product-connection.integration.test.ts`).
 */

const POLL_MS = 1;
/** Long enough for many reads of the parent, and for whatever one of them settled to be seen. */
const SETTLE_MS = 20;
const LAUNCHER = 4242;
const SUBREAPER = 977;
const BOUND_MS = 4000;

/** Whether `promise` has settled by the time every microtask queued so far has run. */
async function isSettled(promise: Promise<unknown>): Promise<boolean> {
  let hasSettled = false;
  const mark = (): void => {
    hasSettled = true;
  };
  promise.then(mark, mark);
  await Bun.sleep(SETTLE_MS);
  return hasSettled;
}

test.each([
  { label: "the first process", adopter: 1 },
  // On a machine with a subreaper the new parent is the subreaper, whose pid is not 1.
  { label: "a subreaper", adopter: SUBREAPER },
])("a parent that dies, leaving the process to $label, is seen gone", async ({ adopter }) => {
  let parent = LAUNCHER;
  const watch = watchParent({ pollMs: POLL_MS, ppid: (): number => parent });
  expect(await isSettled(watch.gone)).toBe(false);
  parent = adopter;
  await watch.gone;
  watch.stop();
});

test("a parent that lives is never seen gone, and a watch that is stopped reads no more", async () => {
  let reads = 0;
  const watch = watchParent({
    pollMs: POLL_MS,
    ppid: (): number => {
      reads += 1;
      return LAUNCHER;
    },
  });
  expect(await isSettled(watch.gone)).toBe(false);
  watch.stop();
  const before = reads;
  expect(await isSettled(watch.gone)).toBe(false);
  expect(reads).toBe(before);
});

test("a translator behind a launcher that dies bounds its end at once, then closes its session after the drain", async () => {
  const gone = Promise.withResolvers<void>();
  const bounds: number[] = [];
  const lines: string[] = [];
  const launcher = launcherWatchOf({
    boundMs: BOUND_MS,
    endWithin: (ms: number): void => {
      bounds.push(ms);
    },
    log: (line: string): void => {
      lines.push(line);
    },
    drainMs: POLL_MS,
    parent: { gone: gone.promise, stop: (): void => undefined },
  });
  expect(launcher.isGone()).toBe(false);
  expect(await isSettled(launcher.closing)).toBe(false);
  expect(bounds).toEqual([]);
  gone.resolve();
  await launcher.closing;
  expect(launcher.isGone()).toBe(true);
  expect(bounds).toEqual([BOUND_MS]);
  expect(lines).toEqual(["seatd-pipe: the launcher is gone; closing the session"]);
});

test("a translator no launcher started watches no parent: its session is never closed for one", async () => {
  const gone = Promise.withResolvers<void>();
  const bounds: number[] = [];
  const launcher = launcherWatchOf({
    boundMs: undefined,
    endWithin: (ms: number): void => {
      bounds.push(ms);
    },
    log: (): void => undefined,
    drainMs: POLL_MS,
    parent: { gone: gone.promise, stop: (): void => undefined },
  });
  gone.resolve();
  expect(await isSettled(launcher.closing)).toBe(false);
  expect(launcher.isGone()).toBe(false);
  expect(bounds).toEqual([]);
});
