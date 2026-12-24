/*
 * The test files `acp-wait-owned.integration.test.ts` runs a `bun test` over, as source text. Each imports the helpers
 * by their absolute path and none mentions how a wait or a process ends: the check is that the helpers end them
 * with no line from the file. `state.ts` is the one module they share, as files of a worker share their modules.
 */

/** The first file's test timeout, which it outlasts on purpose. */
const GIVEN_UP_AFTER_MS = 200;
/** Past the first file's timeout: a sibling test keeps the file running, as the suite's integration files do. */
const SIBLING_MS = 400;
/** After the first file ends (about 400 ms in) and before the next looks last, so a note not cleared would be said. */
const NOTE_AFTER_MS = 700;
/** Long enough for a poll loop left running to look hundreds of times, and past the sweep that ends what a file left. */
const LOOKS_WINDOW_MS = 500;

const STATE = `
export const left: {
  child?: Bun.Subprocess;
  looks: number;
  said: string[];
  unwound: PromiseWithResolvers<void>;
} = { looks: 0, said: [], unwound: Promise.withResolvers<void>() };
`;

function timesOut(here: string): string {
  return `
import { test } from "bun:test";
import { makeSharedFolder, ownChild, ownFolder } from "${here}/_acp-owned-processes.ts";
import { waitUntil } from "${here}/_acp-wait.ts";
import { left } from "./state.ts";

test("a wait in a test the runner gives up on, with a process and folders the scene made", async () => {
  ownFolder(process.cwd() + "/for-the-file");
  makeSharedFolder(process.cwd() + "/shared");
  const child = Bun.spawn({ cmd: ["sleep", "60"], stdout: "ignore", stderr: "ignore" });
  ownChild(child);
  left.child = child;
  try {
    await waitUntil(() => { left.looks += 1; return false; }, "a thing that never comes", {
      noteAfterMs: ${NOTE_AFTER_MS},
      say: (line: string): void => { left.said.push(line); },
    });
  } finally {
    left.unwound.resolve();
  }
}, ${GIVEN_UP_AFTER_MS});

// Another test of the file runs beside the first as the suite's integration tests do, so Bun ends no process of the
// one that timed out.
test("a test beside it", async () => {
  await Bun.sleep(${SIBLING_MS});
});
`;
}

const CHECKS = `
import { existsSync } from "node:fs";
import { expect, test } from "bun:test";
import { left } from "./state.ts";

test("in the next file, the waits stopped, the process and the file's folder are gone and no note comes", async () => {
  await left.unwound.promise;
  await left.child?.exited;
  expect(left.child?.signalCode).not.toBeNull();
  while (existsSync(process.cwd() + "/for-the-file")) {
    await Bun.sleep(1);
  }
  const looksAtTheEnd = left.looks;
  await Bun.sleep(${LOOKS_WINDOW_MS});
  expect(left.looks).toBe(looksAtTheEnd);
  expect(left.said).toEqual([]);
  expect(existsSync(process.cwd() + "/shared")).toBe(true);
});
`;

export { CHECKS, STATE, timesOut };
