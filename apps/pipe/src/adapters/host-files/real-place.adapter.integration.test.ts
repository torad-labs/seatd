import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { realPlaceOf } from "./real-place.adapter.ts";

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

test("a path that exists is its own real place", () => {
  expect(realPlaceOf(`${ROOT}/proj/src/a.ts`)).toBe(`${ROOT}/proj/src/a.ts`);
});

test("a path through a link lands where the link points", () => {
  expect(realPlaceOf(`${ROOT}/proj/escape/secret`)).toBe(`${ROOT}/outside/secret`);
});

test("a file not made yet lands under its folder's real place", () => {
  expect(realPlaceOf(`${ROOT}/proj/src/new/b.ts`)).toBe(`${ROOT}/proj/src/new/b.ts`);
  expect(realPlaceOf(`${ROOT}/proj/escape/new/b.ts`)).toBe(`${ROOT}/outside/new/b.ts`);
});

test("a link that points nowhere, which a write would follow, cannot be known", () => {
  expect(realPlaceOf(`${ROOT}/proj/dangling`)).toBeUndefined();
  expect(realPlaceOf(`${ROOT}/proj/dangling/x`)).toBeUndefined();
});

test("a link loop, a relative path and a .. part cannot be known", () => {
  expect(realPlaceOf(`${ROOT}/proj/loop`)).toBeUndefined();
  expect(realPlaceOf("proj/src/a.ts")).toBeUndefined();
  expect(realPlaceOf(`${ROOT}/proj/missing/../../outside`)).toBeUndefined();
});
