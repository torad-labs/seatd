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
import { ownChild } from "${here}/_acp-owned-processes.ts";
import { waitUntil } from "${here}/_acp-wait.ts";
import { left } from "./state.ts";

test("a wait in a test the runner gives up on, with a process the scene started", async () => {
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
import { expect, test } from "bun:test";
import { left } from "./state.ts";

test("in the next file, the waits stopped, the process is gone and no note comes", async () => {
  await left.unwound.promise;
  await left.child?.exited;
  expect(left.child?.signalCode).not.toBeNull();
  const looksAtTheEnd = left.looks;
  await Bun.sleep(${LOOKS_WINDOW_MS});
  expect(left.looks).toBe(looksAtTheEnd);
  expect(left.said).toEqual([]);
});
`;

function leavesWait(here: string): string {
  return `
import { expect, test } from "bun:test";
import { waitUntil } from "${here}/_acp-wait.ts";

test("a passing test that leaves a wait nobody awaits", () => {
  waitUntil(() => false, "a thing nobody awaits");
  expect(1).toBe(1);
});
`;
}

/** A next file that lives for `forMs`: the leftover wait is seen by it, or not, depending on how long it runs. */
function nextFile(forMs: number): string {
  return `
import { expect, test } from "bun:test";

test("the next file", async () => {
  await Bun.sleep(${forMs});
  expect(1).toBe(1);
});
`;
}

/** The last file of a run: its test times out with a child that is not detached, one that is, and a folder. */
function lastFile(here: string): string {
  return `
import { test } from "bun:test";
import { ownChild, ownFolder } from "${here}/_acp-owned-processes.ts";
import { waitUntil } from "${here}/_acp-wait.ts";

test("the last file times out holding a child, a detached child and a folder", async () => {
  const plain = Bun.spawn({ cmd: ["sleep", "60"], stdout: "ignore", stderr: "ignore" });
  ownChild(plain);
  const detached = Bun.spawn({ cmd: ["sleep", "60"], stdout: "ignore", stderr: "ignore", detached: true });
  ownChild(detached);
  const folder = process.cwd() + "/held-folder";
  ownFolder(folder);
  await Bun.write(process.cwd() + "/held.json", JSON.stringify({ pids: [plain.pid, detached.pid], folder }));
  await waitUntil(() => false, "a thing that never comes");
}, ${GIVEN_UP_AFTER_MS});

// A sibling keeps the file running past the timeout, as the suite's integration files do.
test("a test beside it", async () => {
  await Bun.sleep(${SIBLING_MS});
});
`;
}

/** The first of two files: a folder for the file and a folder for the process, made through the helpers. */
function makesFolders(here: string): string {
  return `
import { expect, test } from "bun:test";
import { ownFolder, ownFolderForProcess } from "${here}/_acp-owned-processes.ts";

test("a file makes a folder of its own and a folder for the process", () => {
  ownFolder(process.cwd() + "/for-the-file");
  ownFolderForProcess(process.cwd() + "/for-the-process");
  expect(1).toBe(1);
});
`;
}

/** The second file: what the first made for itself is gone, what it made for the process is not. */
const FINDS_FOLDERS = `
import { existsSync } from "node:fs";
import { expect, test } from "bun:test";

test("in the next file, the folder of the first file is gone and the process's folder is not", async () => {
  const forTheFile = process.cwd() + "/for-the-file";
  const forTheProcess = process.cwd() + "/for-the-process";
  while (existsSync(forTheFile)) {
    await Bun.sleep(1);
  }
  await Bun.sleep(${LOOKS_WINDOW_MS});
  expect(existsSync(forTheProcess)).toBe(true);
});
`;

export { CHECKS, FINDS_FOLDERS, lastFile, leavesWait, makesFolders, nextFile, STATE, timesOut };
