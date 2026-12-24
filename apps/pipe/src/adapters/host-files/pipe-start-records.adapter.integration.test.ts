import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { waitUntil } from "../../acp/_acp-wait.ts";
import { createStartRecordStore } from "./pipe-start-records.adapter.ts";

/*
 * Integration test for `pipe-start-records.adapter.ts`: the folder where one user's launchers leave each other what a
 * `start_session` call asked, over real files. A record decides which model a new session starts on, so the folder
 * and every file in it are private to the user, a record that is a link or has other people's permission bits is
 * never read, and removing a record is the claim on it.
 */

const OWNER_ONLY = 0o600;
const OWNER_DIR = 0o700;
const PERMISSION_BITS = 0o777;
const GROUP_READABLE = 0o640;
const OTHER_WRITABLE = 0o606;
const OWNER_READ_ONLY = 0o400;
const OWNER_ALL = 0o700;
const MAX_RECORD_BYTES = 65_536;
const TOO_BIG_RECORD_BYTES = 70_000;
const WATCH_SETTLE_STEPS = 5;
const POLL_STEP_MS = 20;
/** How often the record is written again until the watch is live: a cadence, not a deadline. */
const REWRITE_EVERY_MS = 100;
const INTENT = "n.local_aaa.one.json";
const CLAIM = "c.local_aaa.local_bbb.json";
const scratchDirs: string[] = [];

// Integration tests run concurrently, so folders are removed once every test is done.
afterAll(() => {
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A folder of the records' own that the store makes itself, inside a scratch folder only this test uses. */
function scratchRecordsDir(): string {
  const scratch = mkdtempSync(`${tmpdir()}/seatd-start-records-`);
  scratchDirs.push(scratch);
  return `${scratch}/seatd-pipe/starts`;
}

function modeOf(path: string): number {
  return statSync(path).mode % (PERMISSION_BITS + 1);
}

test("private intent and claim records survive replacement and reopening without listing scratch files", () => {
  const dir = scratchRecordsDir();
  const store = createStartRecordStore(dir);
  expect(store.read(INTENT)).toBeUndefined();
  expect(store.remove(INTENT)).toBe(false);
  expect(store.write(INTENT, '{"asker":"x"}')).toBe(true);

  expect(store.read(INTENT)).toBe('{"asker":"x"}');
  expect(store.names()).toEqual([INTENT]);

  expect(store.write(CLAIM, "first")).toBe(true);
  expect(store.write(CLAIM, "second")).toBe(true);
  expect(store.read(CLAIM)).toBe("second");
  expect(modeOf(dir)).toBe(OWNER_DIR);
  expect(modeOf(`${dir}/${INTENT}`)).toBe(OWNER_ONLY);
  expect(modeOf(`${dir}/${CLAIM}`)).toBe(OWNER_ONLY);
  writeFileSync(`${dir}/notes.txt`, "not a record", { mode: OWNER_ONLY });
  writeFileSync(`${dir}/n.a.b.json.tmp`, "a leftover", { mode: OWNER_ONLY });

  for (const name of ["notes.txt", "../outside.json", "n.a.b.json.tmp"]) {
    expect(store.read(name), name).toBeUndefined();
    expect(store.write(name, "x"), name).toBe(false);
    expect(store.remove(name), name).toBe(false);
  }
  expect(statSync(`${dir}/notes.txt`).isFile()).toBe(true);
  expect([...store.names()].sort()).toEqual([CLAIM, INTENT].sort());
  const reopened = createStartRecordStore(dir);
  expect([...reopened.names()].sort()).toEqual([CLAIM, INTENT].sort());
  expect(reopened.read(CLAIM)).toBe("second");
  expect(reopened.read(INTENT)).toBe('{"asker":"x"}');
  expect([reopened.remove(INTENT), store.remove(INTENT)]).toEqual([true, false]);
  expect(store.names()).toEqual([CLAIM]);
  expect(reopened.read(INTENT)).toBeUndefined();
  expect(store.remove(CLAIM)).toBe(true);
  expect(reopened.names()).toEqual([]);
});

test("a link planted under a record's name is not read, though what it points to is a good record", () => {
  const dir = scratchRecordsDir();
  const store = createStartRecordStore(dir);
  const target = `${dir}/../target.txt`;
  writeFileSync(target, "forged", { mode: OWNER_ONLY });
  symlinkSync(target, `${dir}/${INTENT}`);

  expect(store.read(INTENT)).toBeUndefined();
  expect(statSync(target).isFile()).toBe(true);
});

test("a record becomes readable only with exactly owner read and write permission", () => {
  const dir = scratchRecordsDir();
  const store = createStartRecordStore(dir);
  store.write(INTENT, "mine");
  store.write(CLAIM, "mine");
  const octal = 8;
  for (const [name, mode] of [
    [INTENT, 0],
    [INTENT, GROUP_READABLE],
    [CLAIM, OTHER_WRITABLE],
    [INTENT, OWNER_READ_ONLY],
    [CLAIM, OWNER_ALL],
  ] as const) {
    chmodSync(`${dir}/${name}`, mode);
    expect(store.read(name), mode.toString(octal)).toBeUndefined();
    chmodSync(`${dir}/${name}`, OWNER_ONLY);
    expect(store.read(name)).toBe("mine");
  }
});

test("rewriting an oversized record restores readability only at the byte limit", () => {
  const store = createStartRecordStore(scratchRecordsDir());
  const full = "x".repeat(MAX_RECORD_BYTES);
  for (const [record, expected] of [
    ["x".repeat(TOO_BIG_RECORD_BYTES), undefined],
    [`${full}x`, undefined],
    [full, full],
  ] as const) {
    const size = String(record.length);
    expect(store.write(INTENT, record), size).toBe(true);
    expect(store.read(INTENT), size).toBe(expected);
  }
});

test("a watcher is called back after a record is written, and no more once it is stopped", async () => {
  const store = createStartRecordStore(scratchRecordsDir());
  const seen = { count: 0 };
  const unwatch = store.watch(() => {
    seen.count += 1;
  });
  expect(unwatch).toBeDefined();

  // macOS FSEvents registers asynchronously after `fs.watch` returns, so the write is repeated until the stream attaches.
  let wroteAt = Number.NEGATIVE_INFINITY;
  let writes = 0;
  await waitUntil(
    () => {
      if (seen.count > 0) {
        return true;
      }
      if (Date.now() - wroteAt >= REWRITE_EVERY_MS) {
        wroteAt = Date.now();
        store.write(INTENT, `write ${writes}`);
        writes += 1;
      }
      return false;
    },
    "the start-record watch to call back",
    { pollMs: POLL_STEP_MS },
  );
  expect(seen.count).toBeGreaterThan(0);

  unwatch?.();
  await Bun.sleep(POLL_STEP_MS);
  const settled = seen.count;
  store.write(CLAIM, "after");
  await Bun.sleep(POLL_STEP_MS * WATCH_SETTLE_STEPS);
  expect(seen.count).toBe(settled);
});
