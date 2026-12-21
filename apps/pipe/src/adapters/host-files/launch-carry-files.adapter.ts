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
 * folder is of (`owner.json`), one record for each row Desktop is still shown (`rows/<row>.json`), a mark for each
 * launch a stop has begun on (`signalled/<token>`), the record a launch has until then (`unsignalled/<token>`, made
 * when the launch is announced), and one for each launch that is nobody's (`disputed/<token>`). Every write is whole
 * or absent: a record is put in place by rename, and the owner record is replaced only by a compare-and-replace
 * (`launch-owner-files.adapter.ts`). Who may write to a folder is decided by its lease, never here
 * (`acp-carried-folders.adapter.ts`).
 *
 * Every read is of a private record in a private folder (`private-record.adapter.ts`): nothing follows a link or
 * reads more of a record than a bound. What is not there is told apart from what could not be read, at every level: a
 * record, a folder's listing, a folder under a root. A name that is no record's, a listing that could not be made
 * and a folder that is not a private one of this user each leave what is there unknown, which is never the same as
 * there being nothing.
 *
 * Names are listed apart from the records they name, so that whoever reads a folder decides how many records it reads
 * at once and counts them before it reads any (`acp-carried-takeover.adapter.ts`). A folder's rows and the folders
 * under a root are listed every one: what a row's Stop, a take-over and a search answer by is never a sample. Only
 * the launches a sweep asks of are bounded, and a folder with more is not swept.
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

/** Where an owner record is while it is being replaced (`launch-owner-files.adapter.ts`). */
const OWNER_TAKEN = "owner.json.taken";

/** How many times both an owner record's names are read before neither is taken to hold one. */
const OWNER_LOOKS = 3;

/**
 * A folder's owner record. While a replace has it aside, the one aside is still the folder's owner, until the new one
 * is linked at the name: a reader in between reads it there, and never takes the folder for nobody's. A replace
 * keeps a record at one name or the other at every moment, so one missed at both was moved between the two reads,
 * and both are read again: none is there only when none is found at either, each time.
 */
function readOwnerSync(dir: string): RecordRead {
  let read: RecordRead = { kind: "absent" };
  for (let look = 0; look < OWNER_LOOKS && read.kind === "absent"; look += 1) {
    read = readPrivateRecordSync(`${dir}/owner.json`, RECORD_BYTES);
    if (read.kind === "absent") {
      read = readPrivateRecordSync(`${dir}/${OWNER_TAKEN}`, RECORD_BYTES);
    }
  }
  return read;
}

function writeRowSync(dir: string, rowId: string, text: string): void {
  replacePrivateFileSync(`${dir}/rows/${rowId}.json`, text);
}

/**
 * One record of `folder`, read by its name and nothing listed. The folder is asked first what it is, as a listing of
 * it asks: a record is read only out of a real directory of this user that nobody else can enter, and what any other
 * folder holds is refused, never taken for a record that is not there.
 */
function readRecordInSync(folder: string, name: string): RecordRead {
  const refusal = privateFolderRefusalSync(folder);
  if (refusal === "absent") {
    return { kind: "absent" };
  }
  if (refusal !== undefined) {
    return { kind: "refused", why: refusal };
  }
  return readPrivateRecordSync(`${folder}/${name}`, RECORD_BYTES);
}

function readRowSync(dir: string, rowId: string): RecordRead {
  return readRecordInSync(`${dir}/rows`, `${rowId}.json`);
}

function removeRowSync(dir: string, rowId: string): void {
  rmSync(`${dir}/rows/${rowId}.json`, { force: true });
}

/** The records of one kind a folder holds, by name, and whether they are all of them. */
interface RecordNames {
  readonly names: readonly string[];
  /**
   * False when the folder could not be listed, holds a name that is no record's, or holds more records than were
   * asked for: what it holds is then not known whole.
   */
  readonly isComplete: boolean;
}

/**
 * The names of the records in `folder` that `nameOf` accepts, and no record read: every one, or at most `limit` of
 * them when one is given. Records on their way into place are passed over. A folder that is not there holds none; any
 * other name, a folder that could not be listed and a record past the limit each make the names incomplete.
 */
function recordNamesSync(
  folder: string,
  how: { readonly limit?: number; nameOf(entry: string): string | undefined },
): RecordNames {
  const listed = listPrivateFolderSync(folder);
  if (listed.kind === "absent") {
    return { names: [], isComplete: true };
  }
  if (listed.kind === "refused") {
    return { names: [], isComplete: false };
  }
  const settled = listed.names.filter((entry) => !PENDING_FILE.test(entry));
  const names = settled.map((entry) => how.nameOf(entry)).filter((name) => name !== undefined);
  const limit = how.limit ?? names.length;
  return {
    names: names.slice(0, limit),
    isComplete: names.length === settled.length && names.length <= limit,
  };
}

/** The rows a folder records, by their ids, and no record read: every one of them, however many. */
function listRowIdsSync(dir: string): RecordNames {
  return recordNamesSync(`${dir}/rows`, {
    nameOf: (entry: string): string | undefined => ROW_FILE.exec(entry)?.groups?.rowId,
  });
}

/** The launches a folder records, by their tokens, and no record read: at most `limit` of them. */
function listLaunchTokensSync(dir: string, limit: number): RecordNames {
  return recordNamesSync(`${dir}/launches`, {
    limit: Math.min(limit, LAUNCHES_READ),
    nameOf: (entry: string): string | undefined => {
      if (TOKEN.test(entry)) {
        return entry;
      }
      return undefined;
    },
  });
}

/** What the launch's own shell appended to its arrival file, as a sweep reads it. */
function readLaunchSync(dir: string, token: string): RecordRead {
  return readRecordInSync(`${dir}/launches`, token);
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

/**
 * Whether the launch still has the record its announcement made of it (`announceLaunchSync`): the one thing that
 * says no stop was ever begun on it. A launch with neither that record nor a stop mark has lost what was done to it,
 * which is never the same as nothing having been done. A record that could not be read throws.
 */
function isUnsignalledSync(dir: string, token: string): boolean {
  if (!TOKEN.test(token)) {
    return false;
  }
  const read = readPrivateRecordSync(`${dir}/unsignalled/${token}`, RECORD_BYTES);
  if (read.kind === "refused") {
    throw new Error(`a launch's record of no stop is not a record: ${read.why}`);
  }
  return read.kind === "record";
}

/** Puts back the record of a launch no stop was begun on, for a stop whose signal was verifiably never delivered. */
function writeUnsignalledSync(dir: string, token: string): void {
  if (!TOKEN.test(token)) {
    throw new Error("a record of no stop names no launch");
  }
  mkdirSync(`${dir}/unsignalled`, { recursive: true, mode: PRIVATE_FOLDER });
  replacePrivateFileSync(`${dir}/unsignalled/${token}`, "");
}

/** Removes the record of a launch no stop was begun on, once a stop's mark is in place for it. */
function removeUnsignalledSync(dir: string, token: string): void {
  if (TOKEN.test(token)) {
    rmSync(`${dir}/unsignalled/${token}`, { force: true });
  }
}

/**
 * Writes that the launch `token` is nobody's (`acp-carried-claims.adapter.ts`), whole or not at all: one record for
 * the launch, which every row that lays claim to it is held to, and which nothing here ever removes.
 */
function writeDisputedLaunchSync(dir: string, token: string): void {
  if (!TOKEN.test(token)) {
    throw new Error("a refusal names no launch");
  }
  mkdirSync(`${dir}/disputed`, { recursive: true, mode: PRIVATE_FOLDER });
  replacePrivateFileSync(`${dir}/disputed/${token}`, "nobody's\n");
}

/**
 * The launches a folder records as nobody's, by their tokens: every one, by name alone, since that a record is there
 * is all it says. Incomplete when they could not be listed or a name there is no launch's.
 */
function listDisputedLaunchesSync(dir: string): RecordNames {
  return recordNamesSync(`${dir}/disputed`, {
    nameOf: (entry: string): string | undefined => {
      if (TOKEN.test(entry)) {
        return entry;
      }
      return undefined;
    },
  });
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

/** What may be a launch witness folder under a recovery root, by name, and whether the root could be listed. */
interface WitnessCandidates {
  readonly dirs: readonly string[];
  /** False when the root could not be listed: what is under it is then not known, which is not there being nothing. */
  readonly isComplete: boolean;
}

/**
 * Every name under the recovery root `root` that a launch witness folder has, as a path, and nothing looked at: what
 * is at each is asked one at a time (`witnessDirStateSync`). A root that is not there has none; one that is not a
 * private folder of this user, or could not be listed, says so.
 */
function listWitnessCandidatesSync(root: string): WitnessCandidates {
  const listed = listPrivateFolderSync(root);
  if (listed.kind === "absent") {
    return { dirs: [], isComplete: true };
  }
  if (listed.kind === "refused") {
    return { dirs: [], isComplete: false };
  }
  return {
    dirs: listed.names.filter((entry) => FOLDER_NAME.test(entry)).map((name) => `${root}/${name}`),
    isComplete: true,
  };
}

/**
 * What is at a launch witness folder's name: `private` is a real directory of this user that only it can enter,
 * which alone is read; `absent` is nothing there; `refused` is anything else (a link, another user's folder, one
 * with looser permissions, one that could not be looked at). What a refused folder holds is not known: it is never
 * read, and never taken for a folder that is not there.
 */
function witnessDirStateSync(dir: string): "private" | "absent" | "refused" {
  const refusal = privateFolderRefusalSync(dir);
  if (refusal === undefined) {
    return "private";
  }
  if (refusal === "absent") {
    return "absent";
  }
  return "refused";
}

export type { RecordNames, WitnessCandidates };
export {
  ensureRecoveryRootSync,
  isUnsignalledSync,
  listDisputedLaunchesSync,
  listLaunchTokensSync,
  listRowIdsSync,
  listWitnessCandidatesSync,
  OWNER_TAKEN,
  PRIVATE_FOLDER,
  RECORD_BYTES,
  readLaunchSync,
  readOwnerSync,
  readRecordInSync,
  readRowSync,
  readStopMarkSync,
  recordNamesSync,
  recoveryRootOf,
  removeRowSync,
  removeStopMarkSync,
  removeUnsignalledSync,
  retireLaunchWitnessDirSync,
  TOKEN,
  witnessDirStateSync,
  writeDisputedLaunchSync,
  writeRowSync,
  writeStopMarkSync,
  writeUnsignalledSync,
};
