import { afterAll, expect, test } from "bun:test";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {
  appendPrivateRecordSync,
  type RecordMaking,
  type RecordRead,
  readPrivateRecordSync,
} from "./private-record.adapter.ts";

/*
 * Integration test for the write side of `private-record.adapter.ts`, against real files: a record is written only
 * when its folders are this user's private ones and what was opened is a regular private file of this user with no
 * other name. A link, a pipe, a folder, a looser mode and a second name are each refused, said why, never waited on,
 * and left as they were, with nothing written in their place.
 */

const PRIVATE_FILE = 0o600;
const PRIVATE_FOLDER = 0o700;
/** A mode's remainder by this is its permission bits. */
const PERMISSION_SPAN = 0o1000;
const GROUP_READS = 0o640;
const ANYBODY_WRITES = 0o602;
const GROUP_ENTERS = 0o750;
const SAID = /\S/u;
const KEPT = "kept\n";
const scratchDirs: string[] = [];

// Integration tests run concurrently, so folders are removed once every test is done.
afterAll(() => {
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function scratch(): string {
  const dir = `/tmp/seatd-private-record-write-test-${crypto.randomUUID()}`;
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

function append(dir: string, name: string, making: RecordMaking): ReturnType<typeof appendPrivateRecordSync> {
  return appendPrivateRecordSync({ folders: [dir], path: `${dir}/${name}` }, { text: "added\n", making });
}

test("new, kept and either govern creation, never truncation, in a private folder", () => {
  const dir = scratch();
  expect(append(dir, "one", "kept")).toEqual({ kind: "absent" });
  expect(existsSync(`${dir}/one`)).toBe(false);
  expect(append(dir, "one", "either")).toEqual({ kind: "written" });
  expect(append(dir, "one", "either")).toEqual({ kind: "written" });
  expect(append(dir, "one", "kept")).toEqual({ kind: "written" });
  expect(readFileSync(`${dir}/one`, "utf8")).toBe("added\nadded\nadded\n");
  expect(statSync(`${dir}/one`).mode % PERMISSION_SPAN).toBe(PRIVATE_FILE);
  expect(append(dir, "fresh", "new")).toEqual({ kind: "written" });
  expect(readFileSync(`${dir}/fresh`, "utf8")).toBe("added\n");
  expect(append(dir, "fresh", "new")).toEqual({ kind: "refused", why: expect.stringMatching(SAID) });
  expect(readFileSync(`${dir}/fresh`, "utf8")).toBe("added\n");
  expect(append(`${dir}/gone`, "one", "either")).toEqual({ kind: "absent" });
  expect(existsSync(`${dir}/gone`)).toBe(false);
});

/** What stands where a record is written, and what the folder's files hold once it has been made. */
const NOT_RECORDS: readonly {
  readonly label: string;
  make(dir: string): void;
  /** The regular files of the folder and their text, which a refused write leaves exactly so. */
  readonly files: Readonly<Record<string, string>>;
  readonly isReadable?: boolean;
}[] = [
  {
    label: "a link to a private record",
    make: (dir: string): void => {
      record(`${dir}/real`, KEPT);
      symlinkSync(`${dir}/real`, `${dir}/it`);
    },
    files: { real: KEPT },
  },
  {
    label: "a link to nothing",
    make: (dir: string): void => symlinkSync(`${dir}/real`, `${dir}/it`),
    files: {},
  },
  { label: "a pipe nobody reads", make: (dir: string): void => pipeAt(`${dir}/it`), files: {} },
  {
    label: "a folder",
    make: (dir: string): void => mkdirSync(`${dir}/it`, { mode: PRIVATE_FOLDER }),
    files: {},
  },
  {
    label: "a file its group may read",
    make: (dir: string): void => record(`${dir}/it`, KEPT, GROUP_READS),
    files: { it: KEPT },
  },
  {
    label: "a file anybody may write",
    make: (dir: string): void => record(`${dir}/it`, KEPT, ANYBODY_WRITES),
    files: { it: KEPT },
  },
  {
    label: "a private file that has another name",
    make: (dir: string): void => {
      record(`${dir}/real`, KEPT);
      linkSync(`${dir}/real`, `${dir}/it`);
    },
    files: { it: KEPT, real: KEPT },
    isReadable: true,
  },
];

/** The regular files in `dir` and what each holds, as the system reads them with no link followed. */
function regularFilesIn(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isFile()) {
      files[entry.name] = readFileSync(`${dir}/${entry.name}`, "utf8");
    }
  }
  return files;
}

test("kept and either both refuse non-private or non-regular records without writing through aliases", () => {
  const bound = 64;
  for (const given of NOT_RECORDS) {
    const dir = scratch();
    given.make(dir);
    // Existing private hard links may be read but must never be appended to.
    let read: RecordRead = { kind: "refused", why: expect.stringMatching(SAID) };
    if (given.isReadable === true) {
      read = { kind: "record", text: KEPT };
    }
    expect(readPrivateRecordSync(`${dir}/it`, bound), given.label).toEqual(read);
    for (const making of ["kept", "either"] as const) {
      const context = `${given.label}, ${making}`;
      expect(append(dir, "it", making), context).toEqual({
        kind: "refused",
        why: expect.stringMatching(SAID),
      });
      expect(regularFilesIn(dir), context).toEqual(given.files);
    }
  }
});

test("a pipe somebody reads is refused before a byte goes into it", () => {
  const dir = scratch();
  pipeAt(`${dir}/it`);
  // Read without waiting: with a reader there, the pipe opens for writing at once.
  const reader = openSync(`${dir}/it`, constants.O_RDONLY + constants.O_NONBLOCK);
  try {
    expect(append(dir, "it", "kept")).toEqual({ kind: "refused", why: "it is not a regular file" });
    expect(append(dir, "it", "either")).toEqual({ kind: "refused", why: "it is not a regular file" });
    // Every writer has closed, so the read ends at once: with nothing, since nothing was written.
    expect(readSync(reader, new Uint8Array(KEPT.length))).toBe(0);
  } finally {
    closeSync(reader);
  }
});

test("a record is written only in folders that are each this user's own and private", () => {
  const dir = scratch();
  mkdirSync(`${dir}/in`, { mode: PRIVATE_FOLDER });
  const inFolders = (folders: readonly string[], name: string): ReturnType<typeof appendPrivateRecordSync> =>
    appendPrivateRecordSync(
      { folders, path: `${folders.at(-1) ?? dir}/${name}` },
      { text: "added\n", making: "either" },
    );
  expect(inFolders([dir, `${dir}/in`], "one")).toEqual({ kind: "written" });
  // A link to the private folder is not the folder.
  symlinkSync(`${dir}/in`, `${dir}/link`);
  expect(inFolders([dir, `${dir}/link`], "two").kind).toBe("refused");
  expect(existsSync(`${dir}/in/two`)).toBe(false);
  // Either folder loosened refuses the write, the outer one as the inner.
  chmodSync(`${dir}/in`, GROUP_ENTERS);
  expect(inFolders([dir, `${dir}/in`], "three").kind).toBe("refused");
  chmodSync(`${dir}/in`, PRIVATE_FOLDER);
  chmodSync(dir, GROUP_ENTERS);
  expect(inFolders([dir, `${dir}/in`], "three").kind).toBe("refused");
  chmodSync(dir, PRIVATE_FOLDER);
  expect(existsSync(`${dir}/in/three`)).toBe(false);
  expect(readFileSync(`${dir}/in/one`, "utf8")).toBe("added\n");
});
