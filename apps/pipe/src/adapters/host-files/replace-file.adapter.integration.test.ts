import { afterAll, expect, test } from "bun:test";
import { replaceFileIfSizeIsSync, replacePrivateFileSync } from "./replace-file.adapter.ts";

/*
 * Integration test for `replace-file.adapter.ts`: a file is replaced by rename only while it is the size it was read
 * at, so a line another process appended meanwhile is never lost, and no temporary file is left behind.
 */

const PERMISSIONS_RANGE = 0o1000;
const OWNER_ONLY = 0o600;
const scratchDirs: string[] = [];

// Integration tests run concurrently, so folders are removed once every test is done.
afterAll(async () => {
  await Promise.all(scratchDirs.splice(0).map((dir) => Bun.$`rm -rf ${dir}`.quiet()));
});

async function fileWith(text: string): Promise<{ readonly dir: string; readonly path: string }> {
  const dir = `/tmp/seatd-replace-test-${crypto.randomUUID()}`;
  scratchDirs.push(dir);
  const path = `${dir}/transcript.jsonl`;
  await Bun.write(path, text);
  return { dir, path };
}

test("replaces the file while it is still the size that was read", async () => {
  const { dir, path } = await fileWith("old\n");

  expect(replaceFileIfSizeIsSync(path, "new\n", "old\n".length)).toBe(true);

  expect(await Bun.file(path).text()).toBe("new\n");
  expect(await Bun.$`ls -A ${dir}`.text()).toBe("transcript.jsonl\n");
});

test("leaves a file that grew since it was read as it is", async () => {
  const { dir, path } = await fileWith("old\nappended meanwhile\n");

  expect(replaceFileIfSizeIsSync(path, "new\n", "old\n".length)).toBe(false);

  expect(await Bun.file(path).text()).toBe("old\nappended meanwhile\n");
  expect(await Bun.$`ls -A ${dir}`.text()).toBe("transcript.jsonl\n");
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
  expect(await Bun.$`ls -A ${dir}/sessions`.text()).toBe("123.json\n");
});
