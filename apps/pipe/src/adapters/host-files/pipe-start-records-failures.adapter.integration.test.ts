import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { createStartRecordStore } from "./pipe-start-records.adapter.ts";

/*
 * Integration test for `pipe-start-records.adapter.ts`: a store never throws. Whatever the file system holds under a
 * record's name, a folder it cannot use or a file a write left behind, it answers nothing and says so through its
 * report unless the failure is only a record not being there.
 */

const OWNER_ONLY = 0o600;
const GROUP_WRITABLE_FOLDER = 0o770;
const TWO_HOURS_S = 7200;
const MS_PER_S = 1000;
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

/** Opens a socket at `path`, which stays listening until the test's scratch folder is removed. */
async function listenAt(path: string): Promise<() => void> {
  const server = createServer();
  await new Promise<void>((resolve) => {
    server.listen(path, resolve);
  });
  return (): void => {
    server.close();
  };
}

test("a record name may open with any lowercase letter and with nothing else", () => {
  const store = createStartRecordStore(scratchRecordsDir());

  expect(store.write("z.local_aaa.one.json", "kept")).toBe(true);
  expect(store.read("z.local_aaa.one.json")).toBe("kept");
  expect(store.write("Z.local_aaa.one.json", "x")).toBe(false);
  expect(store.write("1.local_aaa.one.json", "x")).toBe(false);
  expect(store.write("ab.local_aaa.one.json", "x")).toBe(false);
  expect(store.names()).toEqual(["z.local_aaa.one.json"]);
});

test("a directory under a record's name is read as nothing, and removing it answers false, never thrown", () => {
  const dir = scratchRecordsDir();
  const store = createStartRecordStore(dir);
  mkdirSync(`${dir}/${INTENT}`);

  expect(store.read(INTENT)).toBeUndefined();
  expect(store.remove(INTENT)).toBe(false);
  expect(store.write(INTENT, "x")).toBe(false);
  expect(store.names()).toEqual([INTENT]);
});

test("a bad socket record is reported without stopping the store; ordinary writes and misses are quiet", async () => {
  const dir = scratchRecordsDir();
  const lines: string[] = [];
  const store = createStartRecordStore(dir, (line) => {
    lines.push(line);
  });

  expect(store.write(INTENT, "mine")).toBe(true);
  expect(store.read(INTENT)).toBe("mine");
  expect(store.remove(INTENT)).toBe(true);
  expect(store.read(INTENT)).toBeUndefined();
  expect(store.remove(INTENT)).toBe(false);
  expect(lines).toEqual([]);

  const close = await listenAt(`${dir}/${INTENT}`);
  try {
    expect(store.read(INTENT)).toBeUndefined();
    expect(store.names()).toEqual([INTENT]);
    expect(store.write(CLAIM, "still works")).toBe(true);
  } finally {
    close();
  }

  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("the start records could not be used");
});

test("a folder that cannot be made is reported and keeps nothing, without throwing", () => {
  const scratch = mkdtempSync(`${tmpdir()}/seatd-start-records-`);
  scratchDirs.push(scratch);
  writeFileSync(`${scratch}/seatd-pipe`, "a file where the folder should be", { mode: OWNER_ONLY });
  const lines: string[] = [];

  const store = createStartRecordStore(`${scratch}/seatd-pipe/starts`, (line) => {
    lines.push(line);
  });

  expect(store.write(INTENT, "x")).toBe(false);
  expect(store.names()).toEqual([]);
  expect(store.watch(() => undefined)).toBeUndefined();
  expect(lines.length).toBeGreaterThan(0);
});

test("a temporary file a write left behind more than an hour ago is swept when the store is made", () => {
  const dir = scratchRecordsDir();
  createStartRecordStore(dir);
  const stale = `${dir}/n.a.b.json.tmp`;
  const fresh = `${dir}/n.a.c.json.tmp`;
  const other = `${dir}/notes.txt`;
  for (const path of [stale, fresh, other]) {
    writeFileSync(path, "left over", { mode: OWNER_ONLY });
  }
  const old = Date.now() / MS_PER_S - TWO_HOURS_S;
  utimesSync(stale, old, old);
  utimesSync(other, old, old);

  const store = createStartRecordStore(dir);
  store.write(INTENT, "mine");

  expect(() => statSync(stale)).toThrow();
  expect(statSync(fresh).isFile()).toBe(true);
  expect(statSync(other).isFile()).toBe(true);
  expect(store.read(INTENT)).toBe("mine");
});

test("a shared folder refuses every operation, reports once and preserves its private records", () => {
  const openFolder = 0o755;
  for (const mode of [openFolder, GROUP_WRITABLE_FOLDER]) {
    const dir = scratchRecordsDir();
    const store = createStartRecordStore(dir);
    expect(store.write(INTENT, "mine")).toBe(true);
    chmodSync(dir, mode);
    const lines: string[] = [];
    const closed = createStartRecordStore(dir, (line) => {
      lines.push(line);
    });
    expect(closed.write(CLAIM, "x")).toBe(false);
    expect(closed.read(INTENT)).toBeUndefined();
    expect(closed.remove(INTENT)).toBe(false);
    expect(closed.watch(() => undefined)).toBeUndefined();
    expect(closed.names()).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(dir);
    expect(lines[0]).toContain("left to Desktop");
    expect(statSync(`${dir}/${INTENT}`).isFile()).toBe(true);
    expect(store.read(INTENT)).toBe("mine");
    expect(store.names()).toEqual([INTENT]);
  }
});
