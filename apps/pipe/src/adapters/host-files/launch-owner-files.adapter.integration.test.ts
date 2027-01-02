import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { readOwnerSync } from "./launch-carry-files.adapter.ts";
import { replaceOwnerIfSync, settleOwnerSync } from "./launch-owner-files.adapter.ts";
import { replacePrivateFileSync } from "./replace-file.adapter.ts";

/*
 * A folder's owner record is replaced only by a compare-and-replace at the file system (`replaceOwnerIfSync`): the
 * record is replaced only if it still reads as expected, and a record any writer puts at its name while the replace is
 * at work is never written over, whether or not that writer takes the folder's lease. With the real file system.
 */

const PRIVATE_FOLDER = 0o700;
const FOUND = '{"session":"a"}\n';
const OURS = '{"session":"b"}\n';
const THEIRS = '{"session":"z"}\n';
const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A private folder whose owner record says `text`; none when `text` is none. */
function folderWith(text: string | undefined): string {
  const dir = realpathSync(mkdtempSync("/tmp/seatd-owner-test-"));
  dirs.push(dir);
  chmodSync(dir, PRIVATE_FOLDER);
  if (text !== undefined) {
    replacePrivateFileSync(`${dir}/owner.json`, text);
  }
  return dir;
}

function ownerIn(dir: string): string | undefined {
  if (!existsSync(`${dir}/owner.json`)) {
    return undefined;
  }
  return readFileSync(`${dir}/owner.json`, "utf8");
}

const isFound = (text: string): boolean => text === FOUND;

test("only the matching owner may be replaced; a missing or different one is left alone", () => {
  for (const [before, after, files] of [
    [undefined, undefined, []],
    [THEIRS, THEIRS, ["owner.json"]],
    [FOUND, OURS, ["owner.json"]],
  ] as const) {
    const dir = folderWith(before);
    const context = before ?? "absent";
    expect(replaceOwnerIfSync(dir, isFound, OURS), context).toBe(before === FOUND);
    expect(ownerIn(dir), context).toBe(after);
    expect(readdirSync(dir), context).toEqual([...files]);
  }
});

test("a writer racing the comparison wins regardless of whether the taken record matched", () => {
  for (const isAsExpected of [false, true]) {
    const dir = folderWith(FOUND);
    const replaced = replaceOwnerIfSync(
      dir,
      (text: string): boolean => {
        // Another writer, which takes no lease, replaces the record between the read and the write.
        replacePrivateFileSync(`${dir}/owner.json`, THEIRS);
        return isAsExpected && isFound(text);
      },
      OURS,
    );
    const context = `matched: ${isAsExpected}`;
    expect(replaced, context).toBe(false);
    expect(ownerIn(dir), context).toBe(THEIRS);
    expect(readdirSync(dir), context).toEqual(["owner.json"]);
  }
});

test("readers and crash recovery prefer the replacement to the taken record when it exists", () => {
  for (const expected of [FOUND, OURS]) {
    const dir = folderWith(undefined);
    expect(readOwnerSync(dir)).toEqual({ kind: "absent" });
    replacePrivateFileSync(`${dir}/owner.json.taken`, FOUND);
    expect(readOwnerSync(dir)).toEqual({ kind: "record", text: FOUND });
    if (expected === OURS) {
      replacePrivateFileSync(`${dir}/owner.json`, OURS);
    }
    expect(readOwnerSync(dir), expected).toEqual({ kind: "record", text: expected });
    settleOwnerSync(dir);
    expect(ownerIn(dir), expected).toBe(expected);
    expect(readdirSync(dir), expected).toEqual(["owner.json"]);
  }
});
