import { afterAll, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { realPathOf } from "./real-path.adapter.ts";

/*
 * The real path of a file, as the bridge needs it to keep an import a memory file makes inside the session's folder:
 * a link is followed, a name with nothing behind it has no real path, and a failure that is not about the name is
 * raised, so a read that went wrong is never taken for a file that is not there.
 */

const scratchDirs: string[] = [];

// Integration tests run concurrently, so folders are removed once every test is done.
afterAll(async () => {
  await Promise.all(scratchDirs.splice(0).map((dir) => Bun.$`rm -rf ${dir}`.quiet()));
});

function scratchFolder(): string {
  const root = `/tmp/seatd-real-path-test-${crypto.randomUUID()}`;
  scratchDirs.push(root);
  mkdirSync(root, { recursive: true });
  return root;
}

test("a path through a link is the path of the file the link leads to", async () => {
  const root = await realPathOf(scratchFolder());
  expect(root).toBeDefined();
  mkdirSync(`${root}/real`);
  writeFileSync(`${root}/real/notes.md`, "x");
  symlinkSync(`${root}/real`, `${root}/link`);
  expect(await realPathOf(`${root}/link/notes.md`)).toBe(`${root}/real/notes.md`);
});

test("a name with no file behind it, under a missing folder, under a file or through a link loop has no real path", async () => {
  const root = scratchFolder();
  writeFileSync(`${root}/file.md`, "x");
  symlinkSync(`${root}/loop-b`, `${root}/loop-a`);
  symlinkSync(`${root}/loop-a`, `${root}/loop-b`);
  for (const name of ["missing.md", "missing/inside.md", "file.md/inside.md", "loop-a"]) {
    expect(await realPathOf(`${root}/${name}`)).toBeUndefined();
  }
});

test("a path the system cannot take at all is raised, not taken for a missing file", async () => {
  await expect(realPathOf("/tmp/seatd-real-path-test\0nul")).rejects.toThrow();
});
