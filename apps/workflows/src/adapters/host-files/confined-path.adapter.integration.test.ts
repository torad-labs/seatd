import { expect, test } from "bun:test";
import { symlinkSync } from "node:fs";
import { canonicalConfinedPath } from "./confined-path.adapter.ts";
import { replayDirectory } from "./workflow-files.adapter.ts";

test("canonicalConfinedPath allows workspace logs and blocks symlink and traversal escapes", () => {
  using work = replayDirectory();
  using outside = replayDirectory();
  symlinkSync(outside.path, `${work.path}/escape`);

  const allowed = canonicalConfinedPath(work.path, `${work.path}/sub/out.log`);
  expect(allowed).toBeDefined();
  expect(allowed?.endsWith("/sub/out.log")).toBe(true);
  expect(canonicalConfinedPath(work.path, `${work.path}/escape/stolen.log`)).toBeUndefined();
  expect(canonicalConfinedPath(work.path, `${work.path}/../stolen.log`)).toBeUndefined();
  expect(canonicalConfinedPath(work.path, "/etc/passwd")).toBeUndefined();
});
