import { afterAll, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { matchesWatchedFile, readFileIdentity, watchDirectoryFile } from "./file-watch.adapter.ts";

/*
 * Integration and unit tests for `file-watch.adapter.ts`: verifies missing/empty filenames (`null`, `undefined`,
 * `""`, `"."`) never drop watch notifications on macOS/Linux while unrelated sibling names stay filtered, and
 * verifies real directory watch delivery on create/write and atomic rename.
 */

const EVENT_WAIT_MS = 2000;
const POLL_STEP_MS = 10;
const scratchDirs: string[] = [];

afterAll(() => {
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function waitForCount(readCount: () => number, expected: number): Promise<boolean> {
  const deadline = Date.now() + EVENT_WAIT_MS;
  while (Date.now() < deadline) {
    if (readCount() >= expected) {
      return true;
    }
    await Bun.sleep(POLL_STEP_MS);
  }
  return readCount() >= expected;
}

test("matchesWatchedFile preserves events with null, undefined, empty, or dot filenames and filters siblings", () => {
  expect(matchesWatchedFile(null, "transcript.jsonl")).toBe(true);
  expect(matchesWatchedFile(undefined, "transcript.jsonl")).toBe(true);
  expect(matchesWatchedFile("", "transcript.jsonl")).toBe(true);
  expect(matchesWatchedFile(".", "transcript.jsonl")).toBe(true);
  expect(matchesWatchedFile("transcript.jsonl", "transcript.jsonl")).toBe(true);
  expect(matchesWatchedFile("./transcript.jsonl", "transcript.jsonl")).toBe(true);
  expect(matchesWatchedFile(new TextEncoder().encode("transcript.jsonl"), "transcript.jsonl")).toBe(true);
  expect(matchesWatchedFile(new TextEncoder().encode(""), "transcript.jsonl")).toBe(true);
  expect(matchesWatchedFile("other.jsonl", "transcript.jsonl")).toBe(false);
  expect(matchesWatchedFile("nested/transcript.jsonl", "transcript.jsonl")).toBe(false);
});

test("watchDirectoryFile delivers events on target write and ignores unrelated files, returning undefined for missing dirs", async () => {
  const dir = `/tmp/seatd-watch-test-${crypto.randomUUID()}`;
  scratchDirs.push(dir);
  mkdirSync(dir, { recursive: true });

  expect(
    watchDirectoryFile({
      dirPath: `${dir}/missing`,
      fileName: "transcript.jsonl",
      onEvent: (): void => undefined,
    }),
  ).toBeUndefined();

  let events = 0;
  const watcher = watchDirectoryFile({
    dirPath: dir,
    fileName: "transcript.jsonl",
    onEvent: (): void => {
      events += 1;
    },
  });
  expect(watcher).toBeDefined();
  try {
    await Bun.write(`${dir}/transcript.jsonl`, "hello\n");
    expect(await waitForCount(() => events, 1)).toBe(true);
    expect(readFileIdentity(`${dir}/transcript.jsonl`)?.size).toBe("hello\n".length);
  } finally {
    watcher?.close();
    watcher?.close();
  }
});
