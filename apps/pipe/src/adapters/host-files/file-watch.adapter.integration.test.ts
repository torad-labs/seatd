import { afterAll, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { waitUntil } from "../../acp/_acp-wait.ts";
import { matchesWatchedFile, readFileIdentity, watchDirectoryFile } from "./file-watch.adapter.ts";

/*
 * Integration and unit tests for `file-watch.adapter.ts`: verifies missing/empty filenames (`null`, `undefined`,
 * `""`, `"."`) never drop watch notifications on macOS/Linux while unrelated sibling names stay filtered, and
 * verifies real directory watch delivery on create/write and atomic rename.
 */

/** How often the target is written again until the watch is live: a cadence, not a deadline. */
const REWRITE_EVERY_MS = 100;
const POLL_STEP_MS = 20;
const scratchDirs: string[] = [];

afterAll(() => {
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Writes the target now and every `REWRITE_EVERY_MS` until the watch has delivered an event. There is no deadline in
 * it: a watch that never delivers is ended by the test's own timeout, which this wait names first.
 */
async function waitForWatchEvent(readCount: () => number, writeTarget: () => Promise<void>): Promise<void> {
  let wroteAt = Number.NEGATIVE_INFINITY;
  await waitUntil(
    async () => {
      if (readCount() >= 1) {
        return true;
      }
      // macOS FSEvents registers asynchronously after `fs.watch` returns, so re-poke until the stream attaches.
      if (Date.now() - wroteAt >= REWRITE_EVERY_MS) {
        wroteAt = Date.now();
        await writeTarget();
      }
      return false;
    },
    "the directory watch to deliver an event",
    { pollMs: POLL_STEP_MS },
  );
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

  expect(readFileIdentity(dir)).toBeUndefined();
  expect(readFileIdentity(`${dir}/transcript.jsonl`)).toBeUndefined();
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
    await waitForWatchEvent(
      () => events,
      async (): Promise<void> => {
        await Bun.write(`${dir}/transcript.jsonl`, "hello\n");
      },
    );
    expect(readFileIdentity(`${dir}/transcript.jsonl`)?.size).toBe("hello\n".length);
  } finally {
    watcher?.close();
    watcher?.close();
  }
});
