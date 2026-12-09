import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";

/*
 * The folder an installed seatd runs from, and the replacing of its build in place while the programs it runs keep
 * running (`seatd upgrade`). Every new entry is made beside the folder's own, on the same filesystem, then renamed
 * over the old one, so each path names a whole old file or a whole new one at every moment: a running daemon keeps
 * the library it mapped, a running translator's launch hook that runs `seatd` again finds a complete program, and
 * nothing is ever written into a file in use. The build replaced is kept, by hard link, in `.seatd-previous` beside
 * it, which `seatd upgrade --rollback` puts back the same way. Unit files are never touched here.
 */

const STAGING_PREFIX = ".seatd-upgrade-";
/** The build the last upgrade or rollback replaced, kept beside the installed one for `--rollback`. */
const PREVIOUS_FOLDER = ".seatd-previous";
const EXECUTABLE_MODE = 0o755;
const LIBRARY_MODE = 0o644;
const NOT_WRITABLE_CODES: ReadonlySet<string> = new Set(["EACCES", "EPERM", "EROFS"]);
const ABSENT_CODES: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR"]);

function codeOf(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

function causeOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

/** What stands at a path: nothing, a regular file, a symbolic link and what it names, or something else. */
type Entry =
  | { readonly kind: "absent" }
  | { readonly kind: "file" }
  | { readonly kind: "link"; readonly target: string }
  | { readonly kind: "other" };

function entryAt(path: string): Entry {
  try {
    const stats = lstatSync(path);
    if (stats.isSymbolicLink()) {
      return { kind: "link", target: readlinkSync(path) };
    }
    if (stats.isFile()) {
      return { kind: "file" };
    }
    return { kind: "other" };
  } catch (error: unknown) {
    const code = codeOf(error);
    if (code !== undefined && ABSENT_CODES.has(code)) {
      return { kind: "absent" };
    }
    throw error;
  }
}

/** A refusal with its code: the folder cannot be written, or anything else that stopped the change. */
interface InstallRefusal {
  readonly code: "NOT_WRITABLE" | "INSTALL_FAILED" | "RELEASE_INVALID";
  readonly reason: string;
}

/** The folder this seatd runs from, the real one behind every link, and the executable in it. */
interface OwnInstall {
  readonly folder: string;
  readonly executable: string;
}

/**
 * Where the running executable really is. Only a build laid out as a release unpacks, a `seatd` beside its applet
 * links, can be replaced: a run from source names Bun, and a program under another name is not such a build.
 */
function ownInstall(): Result<OwnInstall, string> {
  const executable = realpathSync(process.execPath);
  const slash = executable.lastIndexOf("/");
  const name = executable.slice(slash + 1);
  if (name !== "seatd") {
    return err(
      `this seatd runs as ${executable}, not as an installed seatd beside its applets; upgrade the way it was installed`,
    );
  }
  return ok({ folder: executable.slice(0, slash), executable });
}

/**
 * A new private folder inside `folder` for the change, on its filesystem, so every rename out of it is atomic. Making
 * it is the test of whether `folder` can be written at all, before anything is fetched.
 */
function openStaging(folder: string): Result<string, InstallRefusal> {
  try {
    return ok(mkdtempSync(`${folder}/${STAGING_PREFIX}`));
  } catch (error: unknown) {
    const code = codeOf(error);
    if (code !== undefined && NOT_WRITABLE_CODES.has(code)) {
      return err({
        code: "NOT_WRITABLE",
        reason: `${folder} cannot be written (${code}); nothing was replaced`,
      });
    }
    return err({ code: "INSTALL_FAILED", reason: `${folder} cannot hold a new build: ${causeOf(error)}` });
  }
}

/** Removes the change's private folder and whatever is left in it. */
function closeStaging(staging: string): void {
  rmSync(staging, { recursive: true, force: true });
}

/** The parts of a release's build, as `seatd upgrade` installs them. */
interface BuildLayout {
  /** The archive's one top folder, `seatd-<version>-<platform>`. */
  readonly archiveFolder: string;
  readonly executableName: string;
  readonly libraryName: string;
  readonly appletNames: readonly string[];
}

/**
 * Unpacks the executable and the library from a release archive into a new folder in `staging`, with each applet
 * made there as a relative link to the executable, and answers that folder. Only those two files are taken from the
 * archive; the links are made here, and its unit files and notices are left out.
 */
async function unpackBuild(
  staging: string,
  input: { readonly archive: Uint8Array; readonly layout: BuildLayout },
): Promise<Result<string, InstallRefusal>> {
  const { layout } = input;
  const unpacked = `${staging}/unpacked`;
  const next = `${staging}/next`;
  mkdirSync(unpacked);
  mkdirSync(next);
  const wanted = [layout.executableName, layout.libraryName];
  try {
    await new Bun.Archive(input.archive).extract(unpacked, {
      glob: wanted.map((name) => `${layout.archiveFolder}/${name}`),
    });
  } catch (error: unknown) {
    return err({ code: "RELEASE_INVALID", reason: `the archive cannot be unpacked: ${causeOf(error)}` });
  }
  for (const name of wanted) {
    const path = `${unpacked}/${layout.archiveFolder}/${name}`;
    if (entryAt(path).kind !== "file") {
      return err({
        code: "RELEASE_INVALID",
        reason: `the archive holds no file ${layout.archiveFolder}/${name}`,
      });
    }
    renameSync(path, `${next}/${name}`);
  }
  chmodSync(`${next}/${layout.executableName}`, EXECUTABLE_MODE);
  chmodSync(`${next}/${layout.libraryName}`, LIBRARY_MODE);
  for (const applet of layout.appletNames) {
    symlinkSync(layout.executableName, `${next}/${applet}`);
  }
  return ok(next);
}

/** Puts a copy of the entry at `from` at `to`: a hard link to the same file, or a new link naming the same target. */
function duplicateEntry(from: string, to: string): void {
  const entry = entryAt(from);
  if (entry.kind === "link") {
    symlinkSync(entry.target, to);
  } else {
    linkSync(from, to);
  }
}

/** What one name in the folder was before the change, and so what the change did to it. */
interface Replaced {
  readonly name: string;
  readonly was: "absent" | "file" | "link";
  /** What a link that was there named. */
  readonly target?: string | undefined;
}

/**
 * Places `from`'s entry for each name over the folder's, one rename each, keeping each one replaced in `keep`. When a
 * step fails, the names already placed get what `keep` holds back, and the reason says the folder is as it was.
 */
function placeBuild(input: {
  readonly folder: string;
  readonly from: string;
  readonly keep: string;
  readonly scratch: string;
  readonly names: readonly string[];
}): Result<readonly Replaced[], InstallRefusal> {
  const { folder, from, keep, scratch, names } = input;
  const replaced: Replaced[] = [];
  for (const name of names) {
    const entry = entryAt(`${folder}/${name}`);
    if (entry.kind === "other") {
      return err({
        code: "INSTALL_FAILED",
        reason: `${folder}/${name} is neither a file nor a link, so it was not replaced; nothing was replaced`,
      });
    }
    if (entry.kind === "link") {
      replaced.push({ name, was: "link", target: entry.target });
    } else {
      replaced.push({ name, was: entry.kind });
    }
  }
  mkdirSync(keep, { recursive: true });
  mkdirSync(scratch, { recursive: true });
  const placed: Replaced[] = [];
  try {
    for (const name of replaced) {
      if (name.was !== "absent") {
        duplicateEntry(`${folder}/${name.name}`, `${keep}/${name.name}`);
      }
      duplicateEntry(`${from}/${name.name}`, `${scratch}/${name.name}`);
      renameSync(`${scratch}/${name.name}`, `${folder}/${name.name}`);
      placed.push(name);
    }
  } catch (error: unknown) {
    putBack({ folder, keep, scratch, placed });
    return err({
      code: "INSTALL_FAILED",
      reason: `replacing the build failed (${causeOf(error)}); the files already replaced were put back`,
    });
  }
  return ok(replaced);
}

/** Returns each placed name to what it was: the kept entry renamed back over it, or the new one removed. */
function putBack(input: {
  readonly folder: string;
  readonly keep: string;
  readonly scratch: string;
  readonly placed: readonly Replaced[];
}): void {
  for (const name of input.placed) {
    const target = `${input.folder}/${name.name}`;
    if (name.was === "absent") {
      rmSync(target, { force: true });
    } else {
      const back = `${input.scratch}/${name.name}.back`;
      duplicateEntry(`${input.keep}/${name.name}`, back);
      renameSync(back, target);
    }
  }
}

/** Every name the folder's build is made of, the library first and the applets last, as they are placed. */
function buildNames(layout: Omit<BuildLayout, "archiveFolder">): readonly string[] {
  return [layout.libraryName, layout.executableName, ...layout.appletNames];
}

/** The kept build `--rollback` would restore, when the folder has one with an executable in it. */
function previousBuild(folder: string, executableName: string): string | undefined {
  const previous = `${folder}/${PREVIOUS_FOLDER}`;
  if (entryAt(`${previous}/${executableName}`).kind === "file") {
    return previous;
  }
  return undefined;
}

/** Makes `kept` the folder's previous build, in place of the one kept before. */
function keepAsPrevious(input: {
  readonly folder: string;
  readonly kept: string;
  readonly staging: string;
}): void {
  const previous = `${input.folder}/${PREVIOUS_FOLDER}`;
  if (entryAt(previous).kind !== "absent") {
    renameSync(previous, `${input.staging}/discarded`);
  }
  renameSync(input.kept, previous);
}

/** The names a kept build holds, of those a build is made of. */
function namesIn(folder: string, names: readonly string[]): readonly string[] {
  return names.filter((name) => entryAt(`${folder}/${name}`).kind !== "absent");
}

export type { BuildLayout, InstallRefusal, OwnInstall, Replaced };
export {
  buildNames,
  closeStaging,
  keepAsPrevious,
  namesIn,
  openStaging,
  ownInstall,
  placeBuild,
  previousBuild,
  unpackBuild,
};
