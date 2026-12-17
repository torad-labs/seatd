import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { testsOn } from "@seatd/host/_platform-tests";
import {
  claimHandoffSync,
  createHandoffDirSync,
  readHandoffSync,
  readReadySync,
  removeHandoffDirSync,
  writeHandoffSync,
  writeReadySync,
} from "./pipe-escape-handoff.adapter.ts";

/*
 * Integration test for `pipe-escape-handoff.adapter.ts`: the hand-off of the no-new-privileges escape holds the
 * launch's environment, so its folder must be fresh and owner-only, its file owner-only and never replaced, and
 * the hand-off is only read when it is the file this launch could have written — a regular file, the reader's
 * own uid, mode 0600, and no link followed. Reading claims nothing; the unlink is the claim exactly one side can win, so anything else
 * found there is refused unread and left standing for the launcher's own claim to settle. The ready file is
 * renamed into place, whole, over whatever stood at its path.
 */

const OWNER_ONLY = 0o600;
const READABLE_BY_ALL = 0o644;
const DIR_ONLY = 0o700;
const PERMISSION_BITS = 0o777;
const CONTENTS = '{"SECRET_KEY":"a key value"}';
const CHILD_PID = 4321;
const OTHER_PID = 9999;
/** What a test that makes, mounts and removes a disk image of its own may take, under a loaded machine's disk. */
const MAKING_A_DRIVE_MS = 60_000;

const scratchDirs: string[] = [];

afterEach(async () => {
  await Promise.all(scratchDirs.splice(0).map((dir) => Bun.$`rm -rf ${dir}`.quiet()));
});

function scratchDirOf(): string {
  const root = `/tmp/seatd-escape-handoff-test-${crypto.randomUUID()}`;
  scratchDirs.push(root);
  mkdirSync(root, { recursive: true });
  return root;
}

/** The uid this test process runs as, read off a file it just made: the owner the hand-off checks expect. */
function ownUidOf(dir: string): number {
  const probe = `${dir}/probe`;
  writeFileSync(probe, "probe");
  return statSync(probe).uid;
}

test("makes a fresh owner-only folder under the prefix, and nothing where the parent is not", () => {
  const root = scratchDirOf();
  const dir = createHandoffDirSync(`${root}/seatd-pipe-escape-`);
  expect(dir).toStartWith(`${root}/seatd-pipe-escape-`);
  expect(statSync(dir ?? "").mode % (PERMISSION_BITS + 1)).toBe(DIR_ONLY);
  expect(createHandoffDirSync(`${root}/missing/seatd-pipe-escape-`)).toBeUndefined();
});

test("writes the hand-off owner-only, refuses a second write over it, and reading leaves it to claim", () => {
  const root = scratchDirOf();
  const uid = ownUidOf(root);
  const path = `${root}/env.json`;
  expect(writeHandoffSync(path, CONTENTS)).toBe(true);
  expect(statSync(path).mode % (PERMISSION_BITS + 1)).toBe(OWNER_ONLY);
  expect(writeHandoffSync(path, "other")).toBe(false);
  expect(readHandoffSync(path, uid)).toEqual({ kind: "read", text: CONTENTS });
  expect(existsSync(path)).toBe(true);
  expect(claimHandoffSync(path)).toBe("claimed");
  expect(existsSync(path)).toBe(false);
});

test("says absent for a hand-off that is not there", () => {
  const root = scratchDirOf();
  const uid = ownUidOf(root);
  expect(readHandoffSync(`${root}/env.json`, uid)).toEqual({ kind: "absent" });
  expect(readHandoffSync(`${root}/gone/env.json`, uid)).toEqual({ kind: "absent" });
});

test("refuses a hand-off of another owner unread, left for the launcher's claim, which lands once", () => {
  const root = scratchDirOf();
  const uid = ownUidOf(root);
  const path = `${root}/env.json`;
  writeHandoffSync(path, CONTENTS);
  expect(readHandoffSync(path, uid + 1)).toEqual({ kind: "refused" });
  expect(existsSync(path)).toBe(true);
  expect(claimHandoffSync(path)).toBe("claimed");
  expect(claimHandoffSync(path)).toBe("absent");
  expect(existsSync(path)).toBe(false);
});

test("refuses a hand-off readable beyond its owner unread, and leaves it standing", () => {
  const root = scratchDirOf();
  const uid = ownUidOf(root);
  const path = `${root}/env.json`;
  writeFileSync(path, CONTENTS);
  chmodSync(path, READABLE_BY_ALL);
  expect(readHandoffSync(path, uid)).toEqual({ kind: "refused" });
  expect(existsSync(path)).toBe(true);
});

test("refuses a link in the hand-off's place unread; claiming it takes the link, never its target", () => {
  const root = scratchDirOf();
  const uid = ownUidOf(root);
  const target = `${root}/elsewhere.json`;
  writeFileSync(target, CONTENTS, { mode: OWNER_ONLY });
  const path = `${root}/env.json`;
  symlinkSync(target, path);
  expect(readHandoffSync(path, uid)).toEqual({ kind: "refused" });
  expect(lstatSync(path).isSymbolicLink()).toBe(true);
  expect(claimHandoffSync(path)).toBe("claimed");
  expect(existsSync(path)).toBe(false);
  expect(readFileSync(target, "utf8")).toBe(CONTENTS);
});

test("the claim lands for exactly one caller, and a hand-off claimed away is absent to its reader", () => {
  const root = scratchDirOf();
  const uid = ownUidOf(root);
  const path = `${root}/env.json`;
  writeHandoffSync(path, CONTENTS);
  expect(claimHandoffSync(path)).toBe("claimed");
  expect(readHandoffSync(path, uid)).toEqual({ kind: "absent" });
});

test("a missing ticket and an unlink error are distinct from a successful claim", () => {
  const root = scratchDirOf();
  const path = `${root}/env.json`;
  expect(claimHandoffSync(path)).toBe("absent");
  mkdirSync(path);
  expect(claimHandoffSync(path)).toBe("failed");
  expect(statSync(path).isDirectory()).toBe(true);
});

test("the ready file is published whole over an earlier one, and reads back only for its owner", () => {
  const root = scratchDirOf();
  const uid = ownUidOf(root);
  const path = `${root}/ready`;
  expect(writeReadySync(path, CHILD_PID)).toBe(true);
  expect(readReadySync(path, uid)).toBe(`${CHILD_PID}\n`);
  expect(writeReadySync(path, OTHER_PID)).toBe(true);
  expect(statSync(path).mode % (PERMISSION_BITS + 1)).toBe(OWNER_ONLY);
  expect(readReadySync(path, uid)).toBe(`${OTHER_PID}\n`);
  expect(readReadySync(path, uid + 1)).toBeUndefined();
  expect(readReadySync(`${root}/absent`, uid)).toBeUndefined();
  expect(existsSync(path)).toBe(true);
  expect(readdirSync(root).filter((name) => name.includes(".tmp"))).toEqual([]);
});

test("a dangling link at the ready file's place is replaced by the file itself, never followed", () => {
  const root = scratchDirOf();
  const uid = ownUidOf(root);
  const path = `${root}/ready`;
  symlinkSync(`${root}/missing-target`, path);
  expect(writeReadySync(path, CHILD_PID)).toBe(true);
  expect(lstatSync(path).isSymbolicLink()).toBe(false);
  expect(readReadySync(path, uid)).toBe(`${CHILD_PID}\n`);
  expect(existsSync(`${root}/missing-target`)).toBe(false);
});

test("something left at a name the pid could predict does not keep the run from saying where it is", () => {
  const root = scratchDirOf();
  const uid = ownUidOf(root);
  const path = `${root}/ready`;
  writeFileSync(`${path}.${CHILD_PID}.tmp`, "left by an earlier run of the same pid");
  expect(writeReadySync(path, CHILD_PID)).toBe(true);
  expect(readReadySync(path, uid)).toBe(`${CHILD_PID}\n`);
  expect(readFileSync(`${path}.${CHILD_PID}.tmp`, "utf8")).toBe("left by an earlier run of the same pid");
});

test("removing the folder takes everything in it, and says nothing when it is gone", () => {
  const root = scratchDirOf();
  const dir = `${root}/handoff`;
  mkdirSync(dir);
  writeFileSync(`${dir}/env.json`, CONTENTS);
  writeFileSync(`${dir}/ready`, `${CHILD_PID}\n`);
  removeHandoffDirSync(dir);
  expect(existsSync(dir)).toBe(false);
  removeHandoffDirSync(dir);
});

testsOn("darwin", () => {
  test(
    "on a drive without hard links the hand-off is not written, so the launch stays in place",
    async () => {
      const root = scratchDirOf();
      const drive = `${root}/drive`;
      mkdirSync(drive);
      await Bun.$`hdiutil create -quiet -size 8m -fs ${"MS-DOS"} -volname SEATDFAT ${root}/fat`.quiet();
      await Bun.$`hdiutil attach -quiet -nobrowse -mountpoint ${drive} ${root}/fat.dmg`.quiet();
      try {
        expect(writeHandoffSync(`${drive}/env.json`, CONTENTS)).toBe(false);
        expect(readdirSync(drive).filter((name) => !name.startsWith("."))).toEqual([]);
      } finally {
        await Bun.$`hdiutil detach -quiet ${drive}`.quiet();
      }
    },
    MAKING_A_DRIVE_MS,
  );
});
