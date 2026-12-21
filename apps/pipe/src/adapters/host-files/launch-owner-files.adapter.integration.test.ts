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

test("a record that still reads as expected is replaced, and nothing is left beside it", () => {
  const dir = folderWith(FOUND);
  expect(replaceOwnerIfSync(dir, isFound, OURS)).toBe(true);
  expect(ownerIn(dir)).toBe(OURS);
  expect(readdirSync(dir)).toEqual(["owner.json"]);
});

test("a record that reads otherwise is left as it is, and nothing is left beside it", () => {
  const dir = folderWith(THEIRS);
  expect(replaceOwnerIfSync(dir, isFound, OURS)).toBe(false);
  expect(ownerIn(dir)).toBe(THEIRS);
  expect(readdirSync(dir)).toEqual(["owner.json"]);
});

test("a folder with no owner record is given none", () => {
  const dir = folderWith(undefined);
  expect(replaceOwnerIfSync(dir, isFound, OURS)).toBe(false);
  expect(readdirSync(dir)).toEqual([]);
});

test.each([
  { label: "the record it was compared with", isAsExpected: true },
  { label: "a record that read otherwise", isAsExpected: false },
])(
  "a record another writer puts at the name while the replace compares $label stands, and is not written over",
  ({ isAsExpected }) => {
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
    expect(replaced).toBe(false);
    expect(ownerIn(dir)).toBe(THEIRS);
    expect(readdirSync(dir)).toEqual(["owner.json"]);
  },
);

test("a record a replace took aside and never wrote over is put back where the replace died, and one replaced is removed", () => {
  const died = folderWith(undefined);
  replacePrivateFileSync(`${died}/owner.json.taken`, FOUND);
  settleOwnerSync(died);
  expect(ownerIn(died)).toBe(FOUND);
  expect(readdirSync(died)).toEqual(["owner.json"]);
  const done = folderWith(OURS);
  replacePrivateFileSync(`${done}/owner.json.taken`, FOUND);
  settleOwnerSync(done);
  expect(ownerIn(done)).toBe(OURS);
  expect(readdirSync(done)).toEqual(["owner.json"]);
});

test("a reader while a replace has the record aside reads the one aside as the owner, and the one at the name beside it once linked", () => {
  const swapping = folderWith(undefined);
  replacePrivateFileSync(`${swapping}/owner.json.taken`, FOUND);
  expect(readOwnerSync(swapping)).toEqual({ kind: "record", text: FOUND });
  replacePrivateFileSync(`${swapping}/owner.json`, OURS);
  expect(readOwnerSync(swapping)).toEqual({ kind: "record", text: OURS });
  expect(readOwnerSync(folderWith(undefined))).toEqual({ kind: "absent" });
});
