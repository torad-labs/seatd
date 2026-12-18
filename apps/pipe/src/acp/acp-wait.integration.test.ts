import { afterAll, expect, setSystemTime, test } from "bun:test";
import { endOwned, owning } from "./_acp-owned-processes.ts";
import { awaiting, endingOf, waitUntil } from "./_acp-wait.ts";

afterAll(endOwned);

/*
 * The wait every real-process scene uses (`_acp-wait.ts`): it ends when the thing happens or when the thing it waits on
 * is over, and never because a clock says the thing is late. The bound it replaces failed a case on a loaded runner,
 * whose bridge took longer than three seconds to show its key.
 */

/** Longer than the three seconds the scene's own bound once allowed a process to show what a test waited for. */
const PAST_THE_OLD_BOUND_MS = 4000;
const NO_NOTE_MS = 60_000;
const LOOKS = 5;
const EXIT_CODE = 3;

test("a wait goes on past the time an old bound allowed, and ends when the thing happens", async () => {
  let looks = 0;
  try {
    await waitUntil(
      () => {
        looks += 1;
        // Each look finds the clock further on: a bound of its own would have given up at the first.
        setSystemTime(new Date(Date.now() + PAST_THE_OLD_BOUND_MS));
        return looks === LOOKS;
      },
      "a slow thing",
      { noteAfterMs: NO_NOTE_MS },
    );
  } finally {
    setSystemTime();
  }
  expect(looks).toBe(LOOKS);
});

test("a process that exits before the thing happens fails the wait at once, with what was awaited, its exit code and its last stderr lines", async () => {
  const child = owning(
    Bun.spawn({
      cmd: ["sh", "-c", `echo first >&2; echo the key was never made >&2; exit ${EXIT_CODE}`],
      stdout: "ignore",
      stderr: "pipe",
    }),
  );
  const started = performance.now();
  const failure = await waitUntil(() => false, "the bridge's key", {
    ending: endingOf(child),
    noteAfterMs: NO_NOTE_MS,
  }).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(Error);
  const message = String(failure);
  expect(message).toContain("never saw the bridge's key");
  expect(message).toContain(`code ${EXIT_CODE}`);
  expect(message).toContain("first\nthe key was never made");
  // At the exit, not at some bound: well under the old bound on any host that can start `sh`.
  expect(performance.now() - started).toBeLessThan(PAST_THE_OLD_BOUND_MS);
});

test("a thing that happens as the process exits still counts", async () => {
  const child = owning(Bun.spawn({ cmd: ["sh", "-c", "exit 0"], stdout: "ignore", stderr: "pipe" }));
  await child.exited;
  // Awaited plainly, not through `.resolves`, which can leave an exited child unreaped (oven-sh/bun#45365).
  expect(
    await waitUntil(() => true, "what the process left", {
      ending: endingOf(child),
      noteAfterMs: NO_NOTE_MS,
    }),
  ).toBeUndefined();
});

test("a wait still going says what it waits for, in its own words, on stderr by default", async () => {
  const said = Promise.withResolvers<string>();
  const release = Promise.withResolvers<undefined>();
  const slow = awaiting(release.promise, "the slow key", {
    noteAfterMs: 1,
    say: (line: string): void => {
      said.resolve(line);
    },
  });
  expect(await said.promise).toBe("still waiting for the slow key\n");
  release.resolve(undefined);
  await slow;
});

test("a process that dies before what it was to send arrives fails that wait at once too, with its exit and stderr", async () => {
  const child = owning(
    Bun.spawn({
      cmd: ["sh", "-c", `echo no receipt for you >&2; exit ${EXIT_CODE}`],
      stdout: "ignore",
      stderr: "pipe",
    }),
  );
  const started = performance.now();
  const failure = await awaiting(new Promise<never>(() => undefined), "the peer's receipt", {
    ending: endingOf(child),
    noteAfterMs: NO_NOTE_MS,
  }).then(
    () => undefined,
    (error: unknown) => error,
  );
  const message = String(failure);
  expect(message).toContain("never saw the peer's receipt");
  expect(message).toContain(`code ${EXIT_CODE}`);
  expect(message).toContain("no receipt for you");
  expect(performance.now() - started).toBeLessThan(PAST_THE_OLD_BOUND_MS);
});

test("the last line a process writes before it exits is read before the wait says it never saw it", async () => {
  const child = owning(
    Bun.spawn({ cmd: ["sh", "-c", "echo the last line"], stdout: "pipe", stderr: "pipe" }),
  );
  const chunks: string[] = [];
  const reading = (async (): Promise<void> => {
    for await (const chunk of child.stdout) {
      chunks.push(new TextDecoder().decode(chunk));
    }
  })();
  await waitUntil(() => chunks.join("").includes("the last line"), "the last line", {
    ending: endingOf(child, { readers: [reading] }),
    noteAfterMs: NO_NOTE_MS,
  });
  expect(chunks.join("")).toContain("the last line");
});
