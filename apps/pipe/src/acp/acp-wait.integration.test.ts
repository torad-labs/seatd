import { afterAll, expect, test } from "bun:test";
import { endOwned, owning } from "./_acp-owned-processes.ts";
import { awaiting, endingOf, waitUntil } from "./_acp-wait.ts";

afterAll(endOwned);

/*
 * The wait every real-process scene uses (`_acp-wait.ts`): it ends when the thing happens or when the thing it waits on
 * is over, and never because a clock says the thing is late. A scene whose process died must fail and say so, and one
 * whose process did its work as it ended must not.
 */

/** A wait that hangs on a dead process would take the test's own limit; at the exit it takes a moment. */
const AT_ONCE_MS = 4000;
const NO_NOTE_MS = 60_000;
const EXIT_CODE = 3;

const WAITS = [
  { kind: "a repeated look", begin: waitUntil.bind(undefined, () => false) },
  { kind: "a promise", begin: awaiting.bind(undefined, new Promise<never>(() => undefined)) },
] as const;

test("a process that exits before the thing happens fails the wait at once, with what was awaited, its exit code and its last stderr lines", async () => {
  for (const { kind, begin } of WAITS) {
    const child = owning(
      Bun.spawn({
        cmd: ["sh", "-c", `echo first >&2; echo the key was never made >&2; exit ${EXIT_CODE}`],
        stdout: "ignore",
        stderr: "pipe",
      }),
    );
    const started = performance.now();
    const failure = await begin("the bridge's key", {
      ending: endingOf(child),
      noteAfterMs: NO_NOTE_MS,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    const message = String(failure);
    expect(message, kind).toContain("never saw the bridge's key");
    expect(message, kind).toContain(`code ${EXIT_CODE}`);
    expect(message, kind).toContain("first\nthe key was never made");
    expect(performance.now() - started, kind).toBeLessThan(AT_ONCE_MS);
  }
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
