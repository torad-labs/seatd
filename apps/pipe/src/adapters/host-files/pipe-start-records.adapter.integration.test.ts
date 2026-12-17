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
const OPEN_FOLDER = 0o755;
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

test("a record written is read back whole, and is among the names kept", () => {
  const store = createStartRecordStore(scratchRecordsDir());

  expect(store.write(INTENT, '{"asker":"x"}')).toBe(true);

  expect(store.read(INTENT)).toBe('{"asker":"x"}');
  expect(store.names()).toEqual([INTENT]);
});

test("a record written again replaces what was there", () => {
  const store = createStartRecordStore(scratchRecordsDir());
  store.write(CLAIM, "first");

  expect(store.write(CLAIM, "second")).toBe(true);

  expect(store.read(CLAIM)).toBe("second");
  expect(store.names()).toEqual([CLAIM]);
});

test("the names kept are what was written and nothing else", () => {
  const dir = scratchRecordsDir();
  const store = createStartRecordStore(dir);
  store.write(INTENT, "one");
  store.write(CLAIM, "two");
  writeFileSync(`${dir}/notes.txt`, "not a record", { mode: OWNER_ONLY });
  writeFileSync(`${dir}/n.a.b.json.tmp`, "a leftover", { mode: OWNER_ONLY });

  expect([...store.names()].sort()).toEqual([CLAIM, INTENT].sort());
  expect(createStartRecordStore(dir).names()).toHaveLength(2);
});

test("a record that is not there is not read, and a name that is no record name is refused whole", () => {
  const dir = scratchRecordsDir();
  const store = createStartRecordStore(dir);
  writeFileSync(`${dir}/notes.txt`, "secret", { mode: OWNER_ONLY });

  expect(store.read(INTENT)).toBeUndefined();
  expect(store.read("notes.txt")).toBeUndefined();
  expect(store.read("../outside.json")).toBeUndefined();
  expect(store.write("../outside.json", "x")).toBe(false);
  expect(store.write("notes.txt", "x")).toBe(false);
  expect(store.remove("notes.txt")).toBe(false);
  expect(statSync(`${dir}/notes.txt`).isFile()).toBe(true);
});

test("the folder is the user's own at mode 0700 and each record is a file at mode 0600", () => {
  const dir = scratchRecordsDir();
  const store = createStartRecordStore(dir);

  store.write(INTENT, "one");
  store.write(CLAIM, "two");

  expect(modeOf(dir)).toBe(OWNER_DIR);
  expect(modeOf(`${dir}/${INTENT}`)).toBe(OWNER_ONLY);
  expect(modeOf(`${dir}/${CLAIM}`)).toBe(OWNER_ONLY);
});

test("a record is removed once: of two removers exactly one is told it removed it", () => {
  const dir = scratchRecordsDir();
  const first = createStartRecordStore(dir);
  const second = createStartRecordStore(dir);
  first.write(INTENT, "one");

  const answers = [first.remove(INTENT), second.remove(INTENT)];

  expect(answers.filter((removed) => removed)).toHaveLength(1);
  expect(answers).toEqual([true, false]);
  expect(first.names()).toEqual([]);
  expect(second.read(INTENT)).toBeUndefined();
});

test("a record never written is removed by no one", () => {
  const store = createStartRecordStore(scratchRecordsDir());

  expect(store.remove(INTENT)).toBe(false);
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

test("a file with group or other permission bits is not read", () => {
  const dir = scratchRecordsDir();
  const store = createStartRecordStore(dir);
  store.write(INTENT, "mine");
  store.write(CLAIM, "mine");

  chmodSync(`${dir}/${INTENT}`, GROUP_READABLE);
  chmodSync(`${dir}/${CLAIM}`, OTHER_WRITABLE);

  expect(store.read(INTENT)).toBeUndefined();
  expect(store.read(CLAIM)).toBeUndefined();

  chmodSync(`${dir}/${INTENT}`, OWNER_ONLY);
  expect(store.read(INTENT)).toBe("mine");
});

test("a file readable by the owner alone but more than it should be, such as 0400 or 0700, is not read", () => {
  const dir = scratchRecordsDir();
  const store = createStartRecordStore(dir);
  store.write(INTENT, "mine");
  store.write(CLAIM, "mine");

  chmodSync(`${dir}/${INTENT}`, OWNER_READ_ONLY);
  chmodSync(`${dir}/${CLAIM}`, OWNER_ALL);

  expect(store.read(INTENT)).toBeUndefined();
  expect(store.read(CLAIM)).toBeUndefined();
});

test("a record larger than a record can be is not read", () => {
  const dir = scratchRecordsDir();
  const store = createStartRecordStore(dir);
  const bigRecord = "x".repeat(TOO_BIG_RECORD_BYTES);

  expect(store.write(INTENT, bigRecord)).toBe(true);

  expect(store.read(INTENT)).toBeUndefined();
});

test("a folder open to others keeps nothing and answers nothing", () => {
  const dir = scratchRecordsDir();
  const store = createStartRecordStore(dir);
  store.write(INTENT, "mine");
  chmodSync(dir, OPEN_FOLDER);

  const closed = createStartRecordStore(dir);

  expect(closed.names()).toEqual([]);
  expect(closed.read(INTENT)).toBeUndefined();
  expect(closed.write(CLAIM, "x")).toBe(false);
  expect(closed.remove(INTENT)).toBe(false);
  expect(closed.watch(() => undefined)).toBeUndefined();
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
