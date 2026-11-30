import { afterAll, expect, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import {
  createHookEnvFileSync,
  readBoundedTextSync,
  readHookEnvFileSync,
  removeHookEnvFileSync,
} from "./hook-env-file.adapter.ts";

/*
 * Integration and unit tests for `hook-env-file.adapter.ts`: verifies reading loops across short reads until EOF
 * or byte cap without truncating or corrupting split UTF-8, and verifies real multi-chunk hook env files, cap
 * enforcement, and symlink refusal.
 */

const SHORT_READ_STEP = 5;
const SMALL_CAP = 12;
const MULTI_CHUNK_BYTES = 70_000;
const OVER_CAP_BYTES = 1_100_000;
const EXPECTED_CAP_BYTES = 1_048_576;
const scratchDirs: string[] = [];

afterAll(() => {
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readBoundedTextSync loops across short reads including split UTF-8 until EOF", () => {
  const source = new TextEncoder().encode("export ALPHA='héllo-wörld'\nexport BETA='done'\n");
  let cursor = 0;

  const text = readBoundedTextSync((buffer, offset, length) => {
    const remaining = source.byteLength - cursor;
    if (remaining <= 0) {
      return 0;
    }
    const count = Math.min(SHORT_READ_STEP, remaining, length);
    buffer.set(source.subarray(cursor, cursor + count), offset);
    cursor += count;
    return count;
  }, source.byteLength * 2);

  expect(text).toBe("export ALPHA='héllo-wörld'\nexport BETA='done'\n");
});

test("readBoundedTextSync stops at maxBytes without reading past the cap", () => {
  const source = new TextEncoder().encode("aaaaabbbbbcccccddddd");
  let cursor = 0;

  const text = readBoundedTextSync((buffer, offset, length) => {
    const remaining = source.byteLength - cursor;
    if (remaining <= 0) {
      return 0;
    }
    const count = Math.min(SHORT_READ_STEP, remaining, length);
    buffer.set(source.subarray(cursor, cursor + count), offset);
    cursor += count;
    return count;
  }, SMALL_CAP);

  expect(text).toBe("aaaaabbbbbcc");
  expect(cursor).toBe(SMALL_CAP);
});

test("reads multi-chunk env files, caps huge files, and refuses symlinks", async () => {
  const root = `/tmp/seatd-hook-env-test-${crypto.randomUUID()}`;
  scratchDirs.push(root);
  mkdirSync(root, { recursive: true });

  const envPath = createHookEnvFileSync(root, "multi-chunk");
  const payload = `export BIG='${"x".repeat(MULTI_CHUNK_BYTES)}'\n`;
  await Bun.write(envPath, payload);
  expect(readHookEnvFileSync(envPath)).toBe(payload);
  removeHookEnvFileSync(envPath);

  const hugePath = createHookEnvFileSync(root, "huge");
  await Bun.write(hugePath, "a".repeat(OVER_CAP_BYTES));
  expect(readHookEnvFileSync(hugePath).length).toBe(EXPECTED_CAP_BYTES);
  removeHookEnvFileSync(hugePath);

  const linkEnvPath = createHookEnvFileSync(root, "symlinked");
  const secret = `${root}/secret.txt`;
  await Bun.write(secret, "export SECRET='no'\n");
  unlinkSync(linkEnvPath);
  symlinkSync(secret, linkEnvPath);
  expect(readHookEnvFileSync(linkEnvPath)).toBe("");
  removeHookEnvFileSync(linkEnvPath);
});
