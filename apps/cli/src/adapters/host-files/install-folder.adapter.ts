import {
  accessSync,
  closeSync,
  constants,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { codeOf, messageOf } from "@seatd/protocol/thrown-error";
import { entryAt } from "./folder-entry.adapter.ts";

/*
 * The folder an installed seatd runs from, as `seatd upgrade` finds and judges it: whether it is an install at all (the
 * screen library beside `seatd`, as every release lays one out), whether another program manages it (`.managed-by`),
 * whether it can be written, and the change's private folders inside it. Every new entry is made in such a folder, on
 * the install's own filesystem, so the swap (build-swap.adapter.ts) moves each into place with one rename.
 */

const STAGING_PREFIX = ".seatd-upgrade-";
/** The build the last upgrade or rollback replaced, kept beside the installed one for `--rollback`. */
const PREVIOUS_FOLDER = ".seatd-previous";
/** Beside a kept build: the schema seatd.db was at when the build was replaced, which that build could open. */
const SCHEMA_RECORD = ".database-schema";
/** A file another program writes into a folder it installed and updates itself (docs/deployment.md). */
const MANAGED_MARKER = ".managed-by";
/** More of a marker than this is not read: its two lines are a name and a command. */
const MARKER_BYTES = 4096;
const NOT_WRITABLE_CODES: ReadonlySet<string> = new Set(["EACCES", "EPERM", "EROFS"]);
const DIGITS = /^\d+$/u;

/** A refusal with its code and its reason, which says whether anything was replaced, and what to do when that is not plain. */
interface InstallRefusal {
  readonly code:
    | "NOT_INSTALLED"
    | "NOT_WRITABLE"
    | "INSTALL_FAILED"
    | "INSTALL_INTERRUPTED"
    | "RELEASE_INVALID";
  readonly reason: string;
  readonly hint?: string | undefined;
}

/** The folder this seatd runs from, the real one behind every link, and the executable in it. */
interface OwnInstall {
  readonly folder: string;
  readonly executable: string;
}

/**
 * Where the running executable (or the one at `program`) really is, every link followed: the folder `seatd upgrade`
 * would change, once it is shown to be an install.
 */
function ownInstall(program: string = process.execPath): Result<OwnInstall, string> {
  const executable = realpathSync(program);
  const slash = executable.lastIndexOf("/");
  const name = executable.slice(slash + 1);
  if (name !== "seatd") {
    return err(
      `this seatd runs as ${executable}, not as an installed release's seatd; upgrade it the way it was installed`,
    );
  }
  return ok({ folder: executable.slice(0, slash), executable });
}

/**
 * Why `folder` is not an installed release, or undefined when it is: `seatd` beside the screen library, as a release
 * unpacks and as the services expect. A lone copy of `seatd` elsewhere (on the PATH, in a scratch folder) is not one,
 * and nothing is made beside it.
 */
function notAnInstall(install: OwnInstall, libraryName: string): InstallRefusal | undefined {
  const executable = entryAt(install.executable).kind;
  const library = entryAt(`${install.folder}/${libraryName}`).kind;
  if (executable === "file" && (library === "file" || library === "link")) {
    return undefined;
  }
  return {
    code: "NOT_INSTALLED",
    reason: `${install.folder} holds no ${libraryName} beside seatd, so it is not an installed seatd release; nothing was replaced`,
  };
}

/** What a managing program wrote in its marker, or why it could not be read; either way the folder is its own. */
type ManagedMarker =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "unreadable"; readonly reason: string };

/** The folder's `.managed-by` marker, or undefined when no other program manages the folder. */
function managedMarker(folder: string): ManagedMarker | undefined {
  const path = `${folder}/${MANAGED_MARKER}`;
  if (entryAt(path).kind === "absent") {
    return undefined;
  }
  try {
    const descriptor = openSync(path, "r");
    try {
      const bytes = new Uint8Array(MARKER_BYTES);
      const read = readSync(descriptor, bytes);
      return { kind: "text", text: new TextDecoder().decode(bytes.subarray(0, read)) };
    } finally {
      closeSync(descriptor);
    }
  } catch (error: unknown) {
    return { kind: "unreadable", reason: codeOf(error) ?? messageOf(error) };
  }
}

/** Why `folder` cannot be written, or undefined when it can. Asked before anything is fetched or made. */
function notWritable(folder: string): InstallRefusal | undefined {
  try {
    accessSync(folder, constants.W_OK);
    return undefined;
  } catch (error: unknown) {
    const code = codeOf(error);
    if (code !== undefined && NOT_WRITABLE_CODES.has(code)) {
      return { code: "NOT_WRITABLE", reason: `${folder} cannot be written (${code}); nothing was replaced` };
    }
    return {
      code: "INSTALL_FAILED",
      reason: `${folder} cannot be used: ${messageOf(error)}; nothing was replaced`,
    };
  }
}

/** A new private folder inside `folder` for one change, on its filesystem, so each rename out of it is atomic. */
function openStaging(folder: string): Result<string, InstallRefusal> {
  try {
    return ok(mkdtempSync(`${folder}/${STAGING_PREFIX}`));
  } catch (error: unknown) {
    return err({
      code: "INSTALL_FAILED",
      reason: `${folder} cannot hold a new build: ${messageOf(error)}; nothing was replaced`,
    });
  }
}

/** Removes a change's private folder and what is left in it. */
function closeStaging(staging: string): void {
  rmSync(staging, { recursive: true, force: true });
}

/**
 * Removes every private folder an earlier change left, as one that was killed leaves its download. Called under the
 * folder's upgrade lock once any journal is settled, so none of them belongs to a running change.
 */
function sweepStaging(folder: string): void {
  for (const name of readdirSync(folder).filter((entry) => entry.startsWith(STAGING_PREFIX))) {
    closeStaging(`${folder}/${name}`);
  }
}

/** The kept build `--rollback` would restore, when the folder has one with an executable in it. */
function previousBuild(folder: string): string | undefined {
  const previous = `${folder}/${PREVIOUS_FOLDER}`;
  if (entryAt(`${previous}/seatd`).kind === "file") {
    return previous;
  }
  return undefined;
}

/** The schema seatd.db was at when the kept build was replaced, or undefined when that was not written down. */
async function recordedSchema(previous: string): Promise<number | undefined> {
  const record = Bun.file(`${previous}/${SCHEMA_RECORD}`);
  if (!(await record.exists())) {
    return undefined;
  }
  const text = (await record.text()).trim();
  if (!DIGITS.test(text)) {
    return undefined;
  }
  return Number(text);
}

/** The real folder the program at `path` is in, links followed; undefined when nothing is there to follow. */
function folderOfProgram(path: string): string | undefined {
  try {
    const real = realpathSync(path);
    return real.slice(0, real.lastIndexOf("/"));
  } catch (error: unknown) {
    if (codeOf(error) !== undefined) {
      return undefined;
    }
    throw error;
  }
}

/** A release swaps the executable by rename. Observe the file on disk before and after
 * taking the writer lock, even when the program requesting the change is an older build. */
function installedIdentity(install: OwnInstall): string | undefined {
  const file = statSync(install.executable, { bigint: true, throwIfNoEntry: false });
  if (file?.isFile() === true) {
    return `${file.dev}:${file.ino}:${file.mtimeNs}:${file.size}`;
  }
  return undefined;
}

export type { InstallRefusal, ManagedMarker, OwnInstall };
export {
  closeStaging,
  folderOfProgram,
  installedIdentity,
  managedMarker,
  notAnInstall,
  notWritable,
  openStaging,
  ownInstall,
  PREVIOUS_FOLDER,
  previousBuild,
  recordedSchema,
  SCHEMA_RECORD,
  sweepStaging,
};
