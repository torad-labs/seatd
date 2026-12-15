import { mkdirSync, rmSync } from "node:fs";
import {
  listPrivateFolderSync,
  privateFolderRefusalSync,
  type RecordRead,
  readPrivateRecordSync,
} from "./private-record.adapter.ts";
import { replacePrivateFileSync } from "./replace-file.adapter.ts";

/*
 * The files that let a launch witness's folder outlive its connection (`acp-carried-launches.policy.ts`): what the
 * folder is of (`owner.json`), one record for each row Desktop is still shown (`rows/<row>.json`), and a mark for
 * each launch a stop has signalled (`signalled/<token>`). Every write is whole or absent: a record is put in place by
 * rename. Who may write to a folder is decided by its lease, never here (`acp-carried-folders.adapter.ts`).
 *
 * Every read is of a private record in a private folder (`private-record.adapter.ts`): nothing follows a link or
 * reads more of a record than a bound. A folder's records are read whole or said to be incomplete: a name that is no
 * record's and a record that could not be read each make the folder's records incomplete, and so does a listing that
 * could not be made, which is never the same as there being none. A folder's rows, and the folders under a root, are
 * read every one: what a row's Stop, a take-over and a search answer by is never a sample. Only the launches a sweep
 * asks of are bounded, and a folder with more is not swept.
 *
 * The folders are made under a root of this user's own in a runtime folder (`ensureRecoveryRootSync`), which nobody
 * else can enter, so that nothing another user leaves in a shared temporary folder is ever listed.
 */

const PRIVATE_FOLDER = 0o700;
const FOLDER_NAME = /^seatd-pipe-launches-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;
const ROW_FILE = /^(?<rowId>[\w-]{1,128})\.json$/u;
/** A record on its way into place (`replacePrivateFileSync`): never a record, and never read. */
const PENDING_FILE = /\.tmp$/u;
/** What names a launch's arrival file and its stop mark: an invocation token as the hook mints it. */
const TOKEN = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;
/** The longest a record of this folder can be; a longer file is not one. */
const RECORD_BYTES = 4096;
/** The most launches a sweep reads of one folder; one with more is not read whole, and so is not swept. */
const LAUNCHES_READ = 4096;
/** What a connection needs of the folder while it runs, and nothing needs after: the hook, the shims, old layouts. */
const MACHINERY: readonly string[] = [".agents", "bin", "calls", "doubt"];

function writeOwnerSync(dir: string, text: string): void {
  replacePrivateFileSync(`${dir}/owner.json`, text);
}

function readOwnerSync(dir: string): RecordRead {
  return readPrivateRecordSync(`${dir}/owner.json`, RECORD_BYTES);
}

function writeRowSync(dir: string, rowId: string, text: string): void {
  replacePrivateFileSync(`${dir}/rows/${rowId}.json`, text);
}

function readRowSync(dir: string, rowId: string): RecordRead {
  return readPrivateRecordSync(`${dir}/rows/${rowId}.json`, RECORD_BYTES);
}

function removeRowSync(dir: string, rowId: string): void {
  rmSync(`${dir}/rows/${rowId}.json`, { force: true });
}

/** What a folder holds of one kind of record, and whether that is all of it. */
interface Records<Entry> {
  readonly entries: readonly Entry[];
  /** False when an entry was skipped, was no record's, or could not be read: the entries are then not the whole. */
  readonly isComplete: boolean;
}

/**
 * The records in `dir/part` whose names `nameOf` accepts, each read as text: every one, or at most `limit` of them
 * when one is given. Records on their way into place are passed over. Any other name, any record that could not be
 * read and any entry past a limit makes the result incomplete.
 */
function readRecordsSync(
  folder: string,
  how: { readonly limit?: number; nameOf(entry: string): string | undefined },
): Records<{ readonly name: string; readonly text: string }> {
  const listed = listPrivateFolderSync(folder);
  if (listed.kind === "absent") {
    return { entries: [], isComplete: true };
  }
  if (listed.kind === "refused") {
    return { entries: [], isComplete: false };
  }
  const entries: { readonly name: string; readonly text: string }[] = [];
  const settled = listed.names.filter((entry) => !PENDING_FILE.test(entry));
  const limit = how.limit ?? settled.length;
  let isComplete = settled.length <= limit;
  for (const entry of settled.slice(0, limit)) {
    const name = how.nameOf(entry);
    let read: RecordRead = { kind: "refused", why: "its name is no record's" };
    if (name !== undefined) {
      read = readPrivateRecordSync(`${folder}/${entry}`, RECORD_BYTES);
    }
    if (read.kind === "record" && name !== undefined) {
      entries.push({ name, text: read.text });
    } else if (read.kind === "refused") {
      isComplete = false;
    }
  }
  return { entries, isComplete };
}

/** The folder's row records as text, by row: every one of them, however many. */
function readRowsSync(dir: string): Records<{ readonly name: string; readonly text: string }> {
  return readRecordsSync(`${dir}/rows`, {
    nameOf: (entry: string): string | undefined => ROW_FILE.exec(entry)?.groups?.rowId,
  });
}

/** What each launch's own shell appended to its arrival file, by the launch's token. */
function readLaunchesSync(dir: string): Records<{ readonly name: string; readonly text: string }> {
  return readRecordsSync(`${dir}/launches`, {
    limit: LAUNCHES_READ,
    nameOf: (entry: string): string | undefined => {
      if (TOKEN.test(entry)) {
        return entry;
      }
      return undefined;
    },
  });
}

/**
 * Writes what a stop has done to a launch (`acp-command-stop-markers.adapter.ts`), whole or not at all, so that no
 * later connection or translator sends the launch another signal.
 */
function writeStopMarkSync(dir: string, token: string, text: string): void {
  if (!TOKEN.test(token)) {
    throw new Error("a stop's mark names no launch");
  }
  mkdirSync(`${dir}/signalled`, { recursive: true, mode: PRIVATE_FOLDER });
  replacePrivateFileSync(`${dir}/signalled/${token}`, text);
}

/** A launch's stop mark as text; nothing when the folder positively has none for it. A mark not read throws. */
function readStopMarkSync(dir: string, token: string): string | undefined {
  if (!TOKEN.test(token)) {
    return undefined;
  }
  const read = readPrivateRecordSync(`${dir}/signalled/${token}`, RECORD_BYTES);
  if (read.kind === "refused") {
    throw new Error(`a stop's mark is not a record: ${read.why}`);
  }
  if (read.kind === "absent") {
    return undefined;
  }
  return read.text;
}

function removeStopMarkSync(dir: string, token: string): void {
  if (TOKEN.test(token)) {
    rmSync(`${dir}/signalled/${token}`, { force: true });
  }
}

/** Removes what only a running connection needs, and leaves the folder's records. */
function retireLaunchWitnessDirSync(dir: string): void {
  for (const part of MACHINERY) {
    rmSync(`${dir}/${part}`, { recursive: true, force: true });
  }
}

/** Where the root of this user's launch witness folders is in the runtime folder `base`; none for a user with no id. */
function recoveryRootOf(base: string): string | undefined {
  const uid = process.getuid?.();
  if (uid === undefined) {
    return undefined;
  }
  return `${base}/seatd-pipe-recovery-${uid}`;
}

/**
 * The root launch witness folders are made under in the runtime folder `base`: a folder of this user's own that
 * nobody else can enter, made if it is not there. Nothing when it cannot be made, or when what is at its name is not
 * such a folder: then nothing is made or listed under it.
 */
function ensureRecoveryRootSync(base: string): string | undefined {
  const root = recoveryRootOf(base);
  if (root === undefined) {
    return undefined;
  }
  try {
    mkdirSync(root, { mode: PRIVATE_FOLDER });
  } catch (error: unknown) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
      return undefined;
    }
  }
  if (privateFolderRefusalSync(root) !== undefined) {
    return undefined;
  }
  return root;
}

/** The launch witness folders under a recovery root, and whether they are all of them. */
interface WitnessDirs {
  readonly dirs: readonly string[];
  /** False when the root could not be listed: the folders are then not known, which is not there being none. */
  readonly isComplete: boolean;
}

/**
 * Every launch witness folder under the recovery root `root`: real directories of this user that only it can enter.
 * A link, another user's folder or one with looser permissions is not listed, whatever its name. A root that is not
 * there has none; one that could not be listed says so.
 */
function listLaunchWitnessDirsSync(root: string): WitnessDirs {
  const listed = listPrivateFolderSync(root);
  if (listed.kind === "absent") {
    return { dirs: [], isComplete: true };
  }
  if (listed.kind === "refused") {
    return { dirs: [], isComplete: false };
  }
  const dirs = listed.names
    .filter((entry) => FOLDER_NAME.test(entry))
    .map((name) => `${root}/${name}`)
    .filter((dir) => privateFolderRefusalSync(dir) === undefined);
  return { dirs, isComplete: true };
}

export type { Records, WitnessDirs };
export {
  ensureRecoveryRootSync,
  listLaunchWitnessDirsSync,
  readLaunchesSync,
  readOwnerSync,
  readRowSync,
  readRowsSync,
  readStopMarkSync,
  recoveryRootOf,
  removeRowSync,
  removeStopMarkSync,
  retireLaunchWitnessDirSync,
  writeOwnerSync,
  writeRowSync,
  writeStopMarkSync,
};
