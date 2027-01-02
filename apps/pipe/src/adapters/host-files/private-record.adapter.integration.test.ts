import { afterAll, expect, test } from "bun:test";

import { record, removeAll, scratchIn } from "./_private-record-scene.ts";

import { readPrivateRecordSync } from "./private-record.adapter.ts";

/*
 * Integration test for `private-record.adapter.ts`, against real files: a record is read only when it is a regular file of this
 * user that nobody else can read or write, in a folder nobody else can enter. A link, a pipe, a looser mode and a
 * file past the bound are each refused and never read, and what is not there is told apart from what was refused.
 */

const BOUND = 64;
const SAID = /\S/u;

const scratchDirs: string[] = [];

// Integration tests run concurrently, so folders are removed once every test is done.
afterAll(() => removeAll(scratchDirs));

function scratch(): string {
  return scratchIn(scratchDirs);
}

test("a private record is read whole, and a path with nothing at it is absent, not refused", () => {
  const dir = scratch();
  record(`${dir}/one`, "kept\n");
  expect(readPrivateRecordSync(`${dir}/one`, BOUND)).toEqual({ kind: "record", text: "kept\n" });
  expect(readPrivateRecordSync(`${dir}/none`, BOUND)).toEqual({ kind: "absent" });
  expect(readPrivateRecordSync(`${dir}/one/below`, BOUND)).toEqual({ kind: "absent" });
  record(`${dir}/full`, "x".repeat(BOUND));
  expect(readPrivateRecordSync(`${dir}/full`, BOUND)).toEqual({ kind: "record", text: "x".repeat(BOUND) });
  record(`${dir}/over`, "x".repeat(BOUND + 1));
  expect(readPrivateRecordSync(`${dir}/over`, BOUND)).toEqual({
    kind: "refused",
    why: expect.stringMatching(SAID),
  });
});
