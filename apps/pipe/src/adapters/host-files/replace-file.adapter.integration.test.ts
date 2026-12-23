import { afterAll, expect, test } from "bun:test";
import { readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync } from "node:fs";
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

test("a size-guarded repair refuses concurrent growth but succeeds against the freshly read size", async () => {
  const { dir, path } = await fileWith("old\n");

  const observed = (await Bun.file(path).stat()).size;
  const grown = "old\nappended meanwhile\n";
  await Bun.write(path, grown);
  expect(replaceFileIfSizeIsSync(path, "new\n", observed)).toBe(false);
  expect(await Bun.file(path).text()).toBe(grown);
  expect(readdirSync(dir)).toEqual(["transcript.jsonl"]);

  expect(replaceFileIfSizeIsSync(path, "new\n", grown.length)).toBe(true);

  expect(await Bun.file(path).text()).toBe("new\n");
  expect((await Bun.file(path).stat()).mode % PERMISSIONS_RANGE).toBe(OWNER_ONLY);
  expect(readdirSync(dir)).toEqual(["transcript.jsonl"]);
});

test("same-size repairs require both current mtime and inode; a fresh repair leaves a planted temp link alone", async () => {
  const { dir, path } = await fileWith("aaaa");
  const original = identityOf(path);
  await Bun.write(path, "bbbb");
  // Use a whole second so the replacement can exactly match even a sub-millisecond filesystem clock.
  const shifted = new Date(original.mtimeMs + MTIME_SHIFT_SECONDS * MS_PER_SECOND);
  shifted.setMilliseconds(0);
  utimesSync(path, shifted, shifted);
  const edited = identityOf(path);
  expect(edited).toEqual({ ...original, mtimeMs: shifted.getTime() });
  expect(replaceFileIfSizeIsSync(path, "cccc", original)).toBe(false);
  expect(await Bun.file(path).text()).toBe("bbbb");
  expect(leftoverTempFiles(dir)).toEqual([]);

  const replacement = `${dir}/replacement.jsonl`;
  await Bun.write(replacement, "dddd");
  utimesSync(replacement, shifted, shifted);
  renameSync(replacement, path);
  const current = identityOf(path);
  expect(current.ino).not.toBe(edited.ino);
  expect(current).toEqual({ ...edited, ino: current.ino });
  expect(replaceFileIfSizeIsSync(path, "cccc", edited)).toBe(false);
  expect(await Bun.file(path).text()).toBe("dddd");
  expect(leftoverTempFiles(dir)).toEqual([]);

  const decoy = `${dir}/decoy.txt`;
  await Bun.write(decoy, "untouched");
  symlinkSync(decoy, `${dir}/.transcript.jsonl.repair.tmp`);
  expect(replaceFileIfSizeIsSync(path, "new\n", current)).toBe(true);
  expect(await Bun.file(path).text()).toBe("new\n");
  expect(await Bun.file(decoy).text()).toBe("untouched");
  expect(leftoverTempFiles(dir)).toEqual([".transcript.jsonl.repair.tmp"]);
});

test("private replacement creates missing folders and cleans up on success and on failed rename", async () => {
  const dir = `/tmp/seatd-replace-test-${crypto.randomUUID()}`;
  scratchDirs.push(dir);
  const path = `${dir}/sessions/123.json`;

  replacePrivateFileSync(path, '{"status":"idle"}');
  expect(await Bun.file(path).text()).toBe('{"status":"idle"}');
  expect((await Bun.file(path).stat()).mode % PERMISSIONS_RANGE).toBe(OWNER_ONLY);

  replacePrivateFileSync(path, '{"status":"busy"}');
  expect(await Bun.file(path).text()).toBe('{"status":"busy"}');

  expect(() => replacePrivateFileSync(`${dir}/sessions`, '{"status":"failed"}')).toThrow();
  expect(await Bun.file(path).text()).toBe('{"status":"busy"}');
  expect(readdirSync(`${dir}/sessions`)).toEqual(["123.json"]);
  expect(leftoverTempFiles(dir)).toEqual([]);
});
