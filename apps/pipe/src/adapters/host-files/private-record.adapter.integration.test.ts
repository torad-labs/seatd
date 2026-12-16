import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import {
  ensureRecoveryRootSync,
  listRowIdsSync,
  listWitnessCandidatesSync,
  readRowSync,
  witnessDirStateSync,
} from "./launch-carry-files.adapter.ts";
import {
  listPrivateFolderSync,
  privateFolderRefusalSync,
  readPrivateRecordSync,
} from "./private-record.adapter.ts";

/*
 * Integration test for `private-record.adapter.ts` and the folder reads built on it
 * (`launch-carry-files.adapter.ts`), against real files: a record is read only when it is a regular file of this
 * user that nobody else can read or write, in a folder nobody else can enter. A link, a pipe, a looser mode and a
 * file past the bound are each refused and never read, and what is not there is told apart from what was refused.
 */

const PRIVATE_FILE = 0o600;
const PRIVATE_FOLDER = 0o700;
const GROUP_READS = 0o640;
const ANYBODY_WRITES = 0o602;
const GROUP_ENTERS = 0o750;
const ANYBODY_ENTERS = 0o755;
const BOUND = 64;
const SAID = /\S/u;
/** More folders than a listing was once cut off at, and more rows than a folder's were. */
const MANY_FOLDERS = 1030;
const MANY_ROWS = 300;
const scratchDirs: string[] = [];

// Integration tests run concurrently, so folders are removed once every test is done.
afterAll(() => {
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function scratch(): string {
  const dir = `/tmp/seatd-private-record-test-${crypto.randomUUID()}`;
  mkdirSync(dir, { mode: PRIVATE_FOLDER });
  scratchDirs.push(dir);
  return dir;
}

function record(path: string, text: string, mode: number = PRIVATE_FILE): void {
  writeFileSync(path, text, { mode });
  // The mode asked for, whatever the process's mask would have left.
  chmodSync(path, mode);
}

function pipeAt(path: string): void {
  const made = Bun.spawnSync(["mkfifo", "-m", "600", path], { stdout: "ignore", stderr: "pipe" });
  if (made.exitCode !== 0) {
    throw new Error(`mkfifo ${path}: ${made.stderr.toString().trim()}`);
  }
}

test("a private record is read whole, and a path with nothing at it is absent, not refused", () => {
  const dir = scratch();
  record(`${dir}/one`, "kept\n");
  expect(readPrivateRecordSync(`${dir}/one`, BOUND)).toEqual({ kind: "record", text: "kept\n" });
  expect(readPrivateRecordSync(`${dir}/none`, BOUND)).toEqual({ kind: "absent" });
  expect(readPrivateRecordSync(`${dir}/one/below`, BOUND)).toEqual({ kind: "absent" });
  record(`${dir}/full`, "x".repeat(BOUND));
  expect(readPrivateRecordSync(`${dir}/full`, BOUND)).toEqual({ kind: "record", text: "x".repeat(BOUND) });
});

test.each([
  {
    label: "a link to a private record",
    make: (dir: string): void => {
      record(`${dir}/real`, "kept\n");
      symlinkSync(`${dir}/real`, `${dir}/it`);
    },
  },
  { label: "a pipe nobody writes to", make: (dir: string): void => pipeAt(`${dir}/it`) },
  { label: "a folder", make: (dir: string): void => mkdirSync(`${dir}/it`, { mode: PRIVATE_FOLDER }) },
  {
    label: "a file its group may read",
    make: (dir: string): void => record(`${dir}/it`, "kept\n", GROUP_READS),
  },
  {
    label: "a file anybody may write",
    make: (dir: string): void => record(`${dir}/it`, "kept\n", ANYBODY_WRITES),
  },
  {
    label: "a file one byte past the bound",
    make: (dir: string): void => record(`${dir}/it`, "x".repeat(BOUND + 1)),
  },
])("$label is refused, said why, and never read or waited on", (given) => {
  const dir = scratch();
  given.make(dir);
  const read = readPrivateRecordSync(`${dir}/it`, BOUND);
  expect(read.kind).toBe("refused");
  expect(read).toEqual({ kind: "refused", why: expect.stringMatching(SAID) });
});

test("a folder is listed only when it is a real directory of this user that nobody else can enter", () => {
  const dir = scratch();
  record(`${dir}/a`, "");
  expect(listPrivateFolderSync(dir)).toEqual({ kind: "names", names: ["a"] });
  expect(listPrivateFolderSync(`${dir}/none`)).toEqual({ kind: "absent" });
  symlinkSync(dir, `${dir}.link`);
  scratchDirs.push(`${dir}.link`);
  expect(listPrivateFolderSync(`${dir}.link`).kind).toBe("refused");
  expect(listPrivateFolderSync(`${dir}/a`).kind).toBe("refused");
  chmodSync(dir, GROUP_ENTERS);
  expect(listPrivateFolderSync(dir).kind).toBe("refused");
  expect(privateFolderRefusalSync(dir)).toBe("others may read or write it");
});

test("the recovery root is made private under a runtime folder, found again, and refused when what is at its name is not this user's private folder", () => {
  const base = scratch();
  const root = ensureRecoveryRootSync(base);
  expect(root).toBe(`${base}/seatd-pipe-recovery-${process.getuid?.()}`);
  expect(privateFolderRefusalSync(root ?? "")).toBeUndefined();
  expect(ensureRecoveryRootSync(base)).toBe(root);
  // Somebody left a looser folder, a file or a link at the name: nothing is made or listed under it.
  chmodSync(root ?? "", ANYBODY_ENTERS);
  expect(ensureRecoveryRootSync(base)).toBeUndefined();
  for (const squat of ["file", "link"] as const) {
    const other = scratch();
    const name = `${other}/seatd-pipe-recovery-${process.getuid?.()}`;
    if (squat === "file") {
      record(name, "");
    } else {
      symlinkSync(base, name);
    }
    expect(ensureRecoveryRootSync(other)).toBeUndefined();
  }
  expect(ensureRecoveryRootSync(`${base}/none`)).toBeUndefined();
});

test("everything with a witness's name under the recovery root is a candidate, and only a real private folder is one to read", () => {
  const root = scratch();
  const name = (): string => `${root}/seatd-pipe-launches-${crypto.randomUUID()}`;
  const real = name();
  mkdirSync(real, { mode: PRIVATE_FOLDER });
  const loose = name();
  mkdirSync(loose, { mode: PRIVATE_FOLDER });
  chmodSync(loose, ANYBODY_ENTERS);
  const link = name();
  symlinkSync(real, link);
  const file = name();
  record(file, "");
  mkdirSync(`${root}/other-folder`, { mode: PRIVATE_FOLDER });
  // What a folder's lease keeps beside it is not a folder.
  record(`${real}.lock`, "");
  const listed = listWitnessCandidatesSync(root);
  expect(listed.isComplete).toBe(true);
  expect(listed.dirs.toSorted()).toEqual([real, loose, link, file].toSorted());
  // What is at a candidate's name is one of three things, and what is refused is never what is not there.
  expect(witnessDirStateSync(real)).toBe("private");
  for (const refused of [loose, link, file]) {
    expect(witnessDirStateSync(refused)).toBe("refused");
  }
  expect(witnessDirStateSync(name())).toBe("absent");
  // A root that is not there has no folders; one that cannot be listed leaves them unknown.
  expect(listWitnessCandidatesSync(`${root}/none`)).toEqual({ dirs: [], isComplete: true });
  chmodSync(root, ANYBODY_ENTERS);
  expect(listWitnessCandidatesSync(root)).toEqual({ dirs: [], isComplete: false });
  chmodSync(root, PRIVATE_FOLDER);
});

test("every folder under the recovery root is listed, and every row of a folder is named, however many there are", () => {
  const root = scratch();
  const dirs: string[] = [];
  for (let made = 0; made < MANY_FOLDERS; made += 1) {
    const dir = `${root}/seatd-pipe-launches-${crypto.randomUUID()}`;
    mkdirSync(dir, { mode: PRIVATE_FOLDER });
    dirs.push(dir);
  }
  const listed = listWitnessCandidatesSync(root);
  expect(listed.isComplete).toBe(true);
  const inOrder = (names: readonly string[]): readonly string[] =>
    names.toSorted((one, other) => one.localeCompare(other));
  expect(inOrder(listed.dirs)).toEqual(inOrder(dirs));

  const [dir] = dirs;
  mkdirSync(`${dir}/rows`, { mode: PRIVATE_FOLDER });
  const rows: string[] = [];
  for (let made = 0; made < MANY_ROWS; made += 1) {
    const rowId = `acp-task-${crypto.randomUUID()}`;
    record(`${dir}/rows/${rowId}.json`, "{}\n");
    rows.push(rowId);
  }
  const named = listRowIdsSync(dir ?? "");
  expect(named.isComplete).toBe(true);
  expect(inOrder(named.names)).toEqual(inOrder(rows));
});

test("a folder's rows are named whole or said to be incomplete, and a row is a record, not there, or refused", () => {
  const dir = scratch();
  expect(listRowIdsSync(dir)).toEqual({ names: [], isComplete: true });
  mkdirSync(`${dir}/rows`, { mode: PRIVATE_FOLDER });
  record(`${dir}/rows/acp-task-1.json`, "one");
  // A record on its way into place is passed over, and nothing else is.
  record(`${dir}/rows/acp-task-2.json.0e5c1a8e-0000-4000-8000-000000000000.tmp`, "half");
  expect(listRowIdsSync(dir)).toEqual({ names: ["acp-task-1"], isComplete: true });
  expect(readRowSync(dir, "acp-task-1")).toEqual({ kind: "record", text: "one" });
  expect(readRowSync(dir, "acp-task-2")).toEqual({ kind: "absent" });
  record(`${dir}/rows/stray`, "");
  expect(listRowIdsSync(dir)).toEqual({ names: ["acp-task-1"], isComplete: false });
  rmSync(`${dir}/rows/stray`);
  // What is at a row's name and is no record is named, and is refused when read: never taken for no row.
  pipeAt(`${dir}/rows/acp-task-3.json`);
  expect(listRowIdsSync(dir).names.toSorted()).toEqual(["acp-task-1", "acp-task-3"]);
  expect(readRowSync(dir, "acp-task-3").kind).toBe("refused");
  rmSync(`${dir}/rows/acp-task-3.json`);
  chmodSync(`${dir}/rows`, ANYBODY_ENTERS);
  expect(listRowIdsSync(dir)).toEqual({ names: [], isComplete: false });
  expect(readRowSync(dir, "acp-task-1").kind).toBe("refused");
});
