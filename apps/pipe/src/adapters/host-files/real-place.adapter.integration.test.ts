import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { realFolderOf, realPlaceOf } from "./real-place.adapter.ts";

/*
 * Where a path really lands, read from a real folder laid out with links: what a permission rule or a folder grant is
 * decided by (`acp-permission-rules.policy.ts`). A place that cannot be known is undefined, never the spelled path.
 */

const ROOT = realpathSync(mkdtempSync(`${tmpdir()}/seatd-real-place-`));
afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

mkdirSync(`${ROOT}/proj/src`, { recursive: true });
mkdirSync(`${ROOT}/outside`);
writeFileSync(`${ROOT}/proj/src/a.ts`, "");
symlinkSync(`${ROOT}/outside`, `${ROOT}/proj/escape`);
symlinkSync(`${ROOT}/outside/new-file`, `${ROOT}/proj/dangling`);
symlinkSync(`${ROOT}/proj/loop`, `${ROOT}/proj/loop`);

test("new and existing names follow the real parent, even outside the project", () => {
  expect(realPlaceOf(`${ROOT}/proj/src/a.ts`)).toBe(`${ROOT}/proj/src/a.ts`);
  expect(realPlaceOf(`${ROOT}/proj/escape/secret`)).toBe(`${ROOT}/outside/secret`);
  expect(realPlaceOf(`${ROOT}/proj/src/new/b.ts`)).toBe(`${ROOT}/proj/src/new/b.ts`);
  expect(realPlaceOf(`${ROOT}/proj/escape/new/b.ts`)).toBe(`${ROOT}/outside/new/b.ts`);
});

test("an invalid or unresolvable prefix never yields an approved place", () => {
  for (const path of [
    `${ROOT}/proj/dangling`,
    `${ROOT}/proj/dangling/x`,
    `${ROOT}/proj/loop`,
    "proj/src/a.ts",
    `${ROOT}/proj/missing/../../outside`,
  ]) {
    expect(realPlaceOf(path), path).toBeUndefined();
  }
});

test("a folder to work in is the real one a path leads to, and nothing when no folder is there", () => {
  expect(realFolderOf(`${ROOT}/proj/src`)).toBe(`${ROOT}/proj/src`);
  expect(realFolderOf(`${ROOT}/proj/escape`)).toBe(`${ROOT}/outside`);
  for (const path of [`${ROOT}/proj/src/a.ts`, `${ROOT}/proj/none`, `${ROOT}/proj/dangling`, "proj/src"]) {
    expect(realFolderOf(path), path).toBeUndefined();
  }
});
