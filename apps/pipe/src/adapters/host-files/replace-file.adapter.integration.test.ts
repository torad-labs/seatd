import { afterAll, expect, test } from "bun:test";
import { mkdirSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync } from "node:fs";
import {
  type ReplaceFileIdentity,
  replaceFileIfSizeIsSync,
  replacePrivateFileSync,
} from "./replace-file.adapter.ts";

/*
 * Integration test for `replace-file.adapter.ts`: a file is replaced by rename only while its full identity
 * `(dev, ino, size, mtimeMs)` matches what was read, using unique exclusive `0600` temp files so no shared
 * `.repair.tmp` is ever used or followed and no `.tmp` file is left behind on mismatch or error.
 */

const PERMISSIONS_RANGE = 0o1000;
const OWNER_ONLY = 0o600;
const MTIME_SHIFT_SECONDS = 5;
const MS_PER_SECOND = 1000;
const scratchDirs: string[] = [];

// Integration tests run concurrently, so folders are removed once every test is done.
afterAll(() => {
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function fileWith(text: string): Promise<{ readonly dir: string; readonly path: string }> {
  const dir = `/tmp/seatd-replace-test-${crypto.randomUUID()}`;
  scratchDirs.push(dir);
  const path = `${dir}/transcript.jsonl`;
  await Bun.write(path, text);
  return { dir, path };
}

function identityOf(path: string): ReplaceFileIdentity {
  const stats = statSync(path);
  return { dev: stats.dev, ino: stats.ino, size: stats.size, mtimeMs: stats.mtimeMs };
}

function leftoverTempFiles(dir: string): string[] {
  return readdirSync(dir).filter((name) => name.includes(".tmp"));
}

test("replaces the file while it is still the size that was read", async () => {
  const { dir, path } = await fileWith("old\n");

  expect(replaceFileIfSizeIsSync(path, "new\n", "old\n".length)).toBe(true);

  expect(await Bun.file(path).text()).toBe("new\n");
  expect((await Bun.file(path).stat()).mode % PERMISSIONS_RANGE).toBe(OWNER_ONLY);
  expect(readdirSync(dir)).toEqual(["transcript.jsonl"]);
});

test("replaces the file when full file identity matches", async () => {
  const { dir, path } = await fileWith("old\n");
  const expected = identityOf(path);

  expect(replaceFileIfSizeIsSync(path, "new\n", expected)).toBe(true);

  expect(await Bun.file(path).text()).toBe("new\n");
  expect(leftoverTempFiles(dir)).toEqual([]);
});

test("leaves a file that grew since it was read as it is", async () => {
  const { dir, path } = await fileWith("old\nappended meanwhile\n");

  expect(replaceFileIfSizeIsSync(path, "new\n", "old\n".length)).toBe(false);

  expect(await Bun.file(path).text()).toBe("old\nappended meanwhile\n");
  expect(readdirSync(dir)).toEqual(["transcript.jsonl"]);
});

test("refuses replacement when same size has a stale mtimeMs and leaves no temp files", async () => {
  const { dir, path } = await fileWith("aaaa");
  const stale = identityOf(path);

  await Bun.write(path, "bbbb");
  const shifted = new Date(stale.mtimeMs + MTIME_SHIFT_SECONDS * MS_PER_SECOND);
  utimesSync(path, shifted, shifted);

  expect(replaceFileIfSizeIsSync(path, "cccc", stale)).toBe(false);
  expect(await Bun.file(path).text()).toBe("bbbb");
  expect(leftoverTempFiles(dir)).toEqual([]);
});

test("refuses replacement when same size and mtimeMs have a different inode and leaves no temp files", async () => {
  const { dir, path } = await fileWith("aaaa");
  const stale = identityOf(path);

  const replacement = `${dir}/replacement.jsonl`;
  await Bun.write(replacement, "bbbb");
  const sameTime = new Date(stale.mtimeMs);
  utimesSync(replacement, sameTime, sameTime);
  renameSync(replacement, path);

  expect(statSync(path).size).toBe(stale.size);
  expect(statSync(path).ino).not.toBe(stale.ino);
  expect(replaceFileIfSizeIsSync(path, "cccc", stale)).toBe(false);
  expect(await Bun.file(path).text()).toBe("bbbb");
  expect(leftoverTempFiles(dir)).toEqual([]);
});

test("does not touch or follow a pre-existing shared .repair.tmp symlink", async () => {
  const { dir, path } = await fileWith("old\n");
  const decoy = `${dir}/decoy.txt`;
  await Bun.write(decoy, "untouched");
  symlinkSync(decoy, `${dir}/.transcript.jsonl.repair.tmp`);

  expect(replaceFileIfSizeIsSync(path, "new\n", identityOf(path))).toBe(true);
  expect(await Bun.file(path).text()).toBe("new\n");
  expect(await Bun.file(decoy).text()).toBe("untouched");
});

test("replaces a private file atomically, creating missing folders and leaving no temp files", async () => {
  const dir = `/tmp/seatd-replace-test-${crypto.randomUUID()}`;
  scratchDirs.push(dir);
  const path = `${dir}/sessions/123.json`;

  replacePrivateFileSync(path, '{"status":"idle"}');
  expect(await Bun.file(path).text()).toBe('{"status":"idle"}');
  expect((await Bun.file(path).stat()).mode % PERMISSIONS_RANGE).toBe(OWNER_ONLY);

  replacePrivateFileSync(path, '{"status":"busy"}');
  expect(await Bun.file(path).text()).toBe('{"status":"busy"}');
  expect(readdirSync(`${dir}/sessions`)).toEqual(["123.json"]);
});

test("cleans up the temporary file when replacePrivateFileSync cannot rename into place", () => {
  const dir = `/tmp/seatd-replace-test-${crypto.randomUUID()}`;
  scratchDirs.push(dir);
  const targetDir = `${dir}/target-is-a-directory`;
  mkdirSync(targetDir, { recursive: true });

  expect(() => replacePrivateFileSync(targetDir, '{"status":"failed"}')).toThrow();
  expect(leftoverTempFiles(dir)).toEqual([]);
});
