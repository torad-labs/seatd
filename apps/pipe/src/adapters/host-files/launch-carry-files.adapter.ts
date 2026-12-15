import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { replacePrivateFileSync } from "./replace-file.adapter.ts";

/*
 * The files that let a launch witness's folder outlive its connection (`acp-carried-launches.policy.ts`): who holds
 * the folder (`owner.json`), one record for each row Desktop is still shown (`rows/<row>.json`), and the claim a
 * translator makes before it takes a folder over (`claim`), and a marker for each launch a stop has signalled
 * (`signalled/<token>`). Every write is whole or absent: a record is put in place
 * by rename, and a claim is made by exclusive creation, which only one of two translators can win. A claim is never
 * broken: nothing tells a claim whose maker died from one still held without a second race.
 *
 * Nothing here follows a link or reads more than a bound: a folder is listed only when it is a real directory of this
 * user that nobody else can enter, and a record larger than a record can be is no record.
 */

const PRIVATE_FOLDER = 0o700;
const PRIVATE_FILE = 0o600;
const PERMISSION_BITS = 0o777;
const FOLDER_NAME = /^seatd-pipe-launches-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;
const ROW_FILE = /^[\w-]{1,128}\.json$/u;
const ABSENT: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR"]);
/** The longest a record of this folder can be; a longer file is not one. */
const RECORD_BYTES = 4096;
/** The most row records read of one folder. */
const ROWS_READ = 256;
/** What a connection needs of the folder while it runs, and nothing needs after: the hook, the shims, old layouts. */
const MACHINERY: readonly string[] = [".agents", "bin", "calls", "doubt"];

function codeOf(error: unknown): string | undefined {
  if (error instanceof Error && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

/** A record's text; nothing when there is none, or when the file is not a record's size. */
function readRecordSync(path: string): string | undefined {
  try {
    const stats = lstatSync(path);
    if (!stats.isFile() || stats.size > RECORD_BYTES) {
      return undefined;
    }
    return readFileSync(path, "utf8");
  } catch (error: unknown) {
    if (ABSENT.has(codeOf(error) ?? "")) {
      return undefined;
    }
    throw error;
  }
}

function writeOwnerSync(dir: string, text: string): void {
  replacePrivateFileSync(`${dir}/owner.json`, text);
}

function readOwnerSync(dir: string): string | undefined {
  return readRecordSync(`${dir}/owner.json`);
}

function writeRowSync(dir: string, rowId: string, text: string): void {
  replacePrivateFileSync(`${dir}/rows/${rowId}.json`, text);
}

function readRowSync(dir: string, rowId: string): string | undefined {
  return readRecordSync(`${dir}/rows/${rowId}.json`);
}

function removeRowSync(dir: string, rowId: string): void {
  rmSync(`${dir}/rows/${rowId}.json`, { force: true });
}

/** The folder's row records as text, at most `ROWS_READ` of them; none of a folder that has no `rows/`. */
function readRowsSync(dir: string): readonly string[] {
  let names: readonly string[];
  try {
    names = readdirSync(`${dir}/rows`);
  } catch (error: unknown) {
    if (ABSENT.has(codeOf(error) ?? "")) {
      return [];
    }
    throw error;
  }
  const texts: string[] = [];
  for (const name of names.filter((entry) => ROW_FILE.test(entry)).slice(0, ROWS_READ)) {
    const text = readRecordSync(`${dir}/rows/${name}`);
    if (text !== undefined) {
      texts.push(text);
    }
  }
  return texts;
}

/** What may name a launch's marker: an invocation token as the hook mints it. */
const TOKEN = /^[\w-]{1,128}$/u;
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
/** A launch's stop mark as text; nothing when the folder has none for it. */
function readStopMarkSync(dir: string, token: string): string | undefined {
  if (!TOKEN.test(token)) {
    return undefined;
  }
  try {
    const stats = lstatSync(`${dir}/signalled/${token}`);
    if (!stats.isFile() || stats.size > RECORD_BYTES) {
      throw new Error("a stop's mark is not a record");
    }
    return readFileSync(`${dir}/signalled/${token}`, "utf8");
  } catch (error: unknown) {
    if (ABSENT.has(codeOf(error) ?? "")) {
      return undefined;
    }
    throw error;
  }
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

/** Makes the folder's one claim; false when another translator made it first, or the folder is no longer there. */
function claimSync(dir: string, text: string): boolean {
  try {
    writeFileSync(`${dir}/claim`, text, { mode: PRIVATE_FILE, flag: "wx" });
    return true;
  } catch (error: unknown) {
    const code = codeOf(error) ?? "";
    if (code === "EEXIST" || ABSENT.has(code)) {
      return false;
    }
    throw error;
  }
}

function unclaimSync(dir: string): void {
  try {
    unlinkSync(`${dir}/claim`);
  } catch (error: unknown) {
    if (!ABSENT.has(codeOf(error) ?? "")) {
      throw error;
    }
  }
}

/**
 * The launch witness folders under `root`, oldest first and at most `limit`: real directories of this user that only
 * it can enter. A link, another user's folder or one with looser permissions is not listed, whatever its name.
 */
function listLaunchWitnessDirsSync(root: string, limit: number): readonly string[] {
  let names: readonly string[];
  try {
    names = readdirSync(root);
  } catch (error: unknown) {
    if (ABSENT.has(codeOf(error) ?? "") || codeOf(error) === "EACCES") {
      return [];
    }
    throw error;
  }
  const uid = process.getuid?.();
  const found: { readonly dir: string; readonly at: number }[] = [];
  for (const name of names.filter((entry) => FOLDER_NAME.test(entry))) {
    const dir = `${root}/${name}`;
    try {
      const stats = lstatSync(dir);
      const isPrivate = stats.mode % (PERMISSION_BITS + 1) === PRIVATE_FOLDER;
      if (stats.isDirectory() && stats.uid === uid && isPrivate) {
        found.push({ dir, at: stats.mtimeMs });
      }
    } catch (error: unknown) {
      if (!ABSENT.has(codeOf(error) ?? "")) {
        throw error;
      }
    }
  }
  return found
    .toSorted((one, other) => one.at - other.at)
    .slice(0, limit)
    .map((folder) => folder.dir);
}

export {
  claimSync,
  listLaunchWitnessDirsSync,
  readOwnerSync,
  readRowSync,
  readRowsSync,
  readStopMarkSync,
  removeRowSync,
  removeStopMarkSync,
  retireLaunchWitnessDirSync,
  unclaimSync,
  writeOwnerSync,
  writeRowSync,
  writeStopMarkSync,
};
