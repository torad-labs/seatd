import { chmodSync, linkSync, mkdirSync, readdirSync, realpathSync, renameSync, symlinkSync } from "node:fs";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { messageOf } from "@seatd/protocol/thrown-error";
import { type Entry, entryAt } from "./folder-entry.adapter.ts";
import type { InstallRefusal } from "./install-folder.adapter.ts";
import { duplicateEntry, requireUsable, SHARED_LIBRARY } from "./swap-steps.adapter.ts";

/*
 * A build made ready in a change's private folder, `next/`, before anything installed is touched: unpacked from a
 * release's archive, or linked from the kept build for a rollback. What a build is made of is read from the build
 * itself, never from the running seatd, so a release that adds an applet or a library installs whole: `seatd`, every
 * link to it, and every other program or shared library beside it. The archive's notices and unit files are left out.
 */

const EXECUTABLE = "seatd";
const PROGRAM_MODE = 0o755;
const LIBRARY_MODE = 0o644;
/** A build ready to be placed: the folder holding it, and its names in the order they are placed. */
interface ReadyBuild {
  readonly trial?: string;
  readonly folder: string;
  readonly names: readonly string[];
}

/** What a build's entry is, for the order it is placed in: a library or program, `seatd` itself, or a link to it. */
type Part = "file" | "executable" | "link";

/**
 * The order a build's names are placed in, and undone in reverse: libraries and other programs first, then `seatd`,
 * then the links. In the moment between the library and `seatd`, a program starting there pairs the old `seatd` with
 * the new library; a library only gains functions, so that pair works, where a new `seatd` beside an old library could
 * look for one it lacks. A run that dies in that moment is undone by the next one, its journal saying so
 * (build-swap.adapter.ts): the old build is put back whole, as the services still run it.
 */
function placingOrder(parts: ReadonlyMap<string, Part>): readonly string[] {
  const rank: Readonly<Record<Part, number>> = { file: 0, executable: 1, link: 2 };
  return [...parts]
    .sort(
      ([left, leftPart], [right, rightPart]) => rank[leftPart] - rank[rightPart] || left.localeCompare(right),
    )
    .map(([name]) => name);
}

/** Whether a build folder's entry is part of the build, left out, or a reason the whole build is refused. */
function partOf(name: string, entry: Entry, source: "archive" | "kept"): Part | "leftOut" | string {
  if (entry.kind === "link") {
    if (source === "kept" || entry.target === EXECUTABLE) {
      return "link";
    }
    return `${name} links to ${entry.target}, not to ${EXECUTABLE}`;
  }
  if (entry.kind !== "file") {
    return `${name} is not a file or a link`;
  }
  if (name === EXECUTABLE) {
    return "executable";
  }
  if (source === "kept" || entry.isExecutable || SHARED_LIBRARY.test(name)) {
    return "file";
  }
  return "leftOut";
}

/** The parts of the build in `folder`, by name; or why it is refused. Names that start with a dot are not read. */
function partsIn(folder: string, source: "archive" | "kept"): Result<ReadonlyMap<string, Part>, string> {
  const parts = new Map<string, Part>();
  for (const name of readdirSync(folder).filter((entry) => !entry.startsWith("."))) {
    const part = partOf(name, entryAt(`${folder}/${name}`), source);
    if (part === "file" || part === "executable" || part === "link") {
      parts.set(name, part);
    } else if (part !== "leftOut") {
      return err(part);
    }
  }
  if (parts.get(EXECUTABLE) !== "executable") {
    return err(`it holds no ${EXECUTABLE} program`);
  }
  return ok(parts);
}

/** A library is read, never run; every other file of a build is a program. */
function modeOf(name: string): typeof LIBRARY_MODE | typeof PROGRAM_MODE {
  if (SHARED_LIBRARY.test(name)) {
    return LIBRARY_MODE;
  }
  return PROGRAM_MODE;
}

/** Moves the parts from `from` into a new `next/` in `staging`, preserving link targets. */
function readyFrom(
  staging: string,
  input: {
    readonly from: string;
    readonly parts: ReadonlyMap<string, Part>;
    move(from: string, to: string): void;
  },
): ReadyBuild {
  const next = `${staging}/next`;
  mkdirSync(next);
  for (const name of input.parts.keys()) {
    input.move(`${input.from}/${name}`, `${next}/${name}`);
  }
  return { folder: next, names: placingOrder(input.parts) };
}

/** Gives each of the ready build's files its mode: a library is read, every other file run. */
function setModes(ready: ReadyBuild, parts: ReadonlyMap<string, Part>): void {
  for (const [name, part] of parts) {
    if (part !== "link") {
      chmodSync(`${ready.folder}/${name}`, modeOf(name));
    }
  }
}

/** The refusal of a build that could not be made ready on this filesystem: out of room, or a move it does not allow. */
function notReady(error: unknown): InstallRefusal {
  return {
    code: "INSTALL_FAILED",
    reason: `the build cannot be made ready beside the installed one: ${messageOf(error)}; nothing was replaced`,
  };
}

/** The archive's one folder, named as the release names it, or why the archive is refused. */
function archiveFolderIn(unpacked: string, archiveFolder: string): Result<string, InstallRefusal> {
  const top = readdirSync(unpacked);
  if (top.length !== 1 || top[0] !== archiveFolder || entryAt(`${unpacked}/${top[0]}`).kind !== "folder") {
    return err({
      code: "RELEASE_INVALID",
      reason: `the archive holds ${top.join(", ") || "nothing"}, not the one folder ${archiveFolder}; nothing was replaced`,
    });
  }
  return ok(`${unpacked}/${archiveFolder}`);
}

/**
 * Unpacks a release archive into `staging` and readies its build. The archive must hold one folder, named as the
 * release names it, and in it only files and links to `seatd`; anything else refuses the release.
 */
async function unpackRelease(
  staging: string,
  input: { readonly archive: Uint8Array; readonly archiveFolder: string },
): Promise<Result<ReadyBuild, InstallRefusal>> {
  const unpacked = `${staging}/unpacked`;
  try {
    mkdirSync(unpacked);
    await new Bun.Archive(input.archive).extract(unpacked);
  } catch (error: unknown) {
    return err({
      code: "RELEASE_INVALID",
      reason: `the archive cannot be unpacked: ${messageOf(error)}; nothing was replaced`,
    });
  }
  const from = archiveFolderIn(unpacked, input.archiveFolder);
  if (!from.ok) {
    return from;
  }
  const parts = partsIn(from.value, "archive");
  if (!parts.ok) {
    return err({
      code: "RELEASE_INVALID",
      reason: `the archive's build is refused: ${parts.error}; nothing was replaced`,
    });
  }
  try {
    const ready = readyFrom(staging, { from: from.value, parts: parts.value, move: renameSync });
    setModes(ready, parts.value);
    return ok(ready);
  } catch (error: unknown) {
    return err(notReady(error));
  }
}

/** Resolve each parent on disk, but read replaced names from the incoming build, even via absolute paths. */
function keptTarget(installed: string, ready: ReadyBuild, name: string): string {
  const seen = new Set<string>();
  let parent = installed;
  let path = `${ready.folder}/${name}`;
  for (;;) {
    if (seen.has(path)) {
      throw new Error(`link loop at ${path}`);
    }
    seen.add(path);
    const entry = entryAt(path);
    if (entry.kind !== "link") {
      return path;
    }
    let { target } = entry;
    if (!target.startsWith("/")) {
      target = `${parent}/${target}`;
    }
    const slash = target.lastIndexOf("/");
    parent = realpathSync(target.slice(0, slash + 1));
    const leaf = target.slice(slash + 1);
    path = `${parent}/${leaf}`;
    if (parent === installed && ready.names.includes(leaf)) {
      path = `${ready.folder}/${leaf}`;
    }
  }
}

/** Only the trial needs rebased library links. Never rewrite the targets in next/. */
function trialForLinks(ready: ReadyBuild, installed: string, staging: string): ReadyBuild {
  const libraries = new Map<string, string>();
  for (const name of ready.names) {
    const entry = entryAt(`${ready.folder}/${name}`);
    if (entry.kind === "link") {
      try {
        const path = keptTarget(installed, ready, name);
        requireUsable(name, path);
        if (SHARED_LIBRARY.test(name)) {
          libraries.set(name, path);
        }
      } catch (error: unknown) {
        throw new Error(`${name} -> ${entry.target}: ${messageOf(error)}`, { cause: error });
      }
    }
  }
  if (libraries.size === 0) {
    return ready;
  }
  const trial = `${staging}/trial`;
  mkdirSync(trial);
  linkSync(`${ready.folder}/${EXECUTABLE}`, `${trial}/${EXECUTABLE}`);
  for (const name of ready.names.filter((part) => SHARED_LIBRARY.test(part))) {
    symlinkSync(libraries.get(name) ?? `${ready.folder}/${name}`, `${trial}/${name}`);
  }
  return { ...ready, trial };
}

/** Readies the kept build for a rollback: each of its files linked into `staging`, so the kept build stays as it is. */
function readyKept(staging: string, previous: string): Result<ReadyBuild, InstallRefusal> {
  const parts = partsIn(previous, "kept");
  if (!parts.ok) {
    return err({
      code: "INSTALL_FAILED",
      reason: `the kept build in ${previous} is refused: ${parts.error}; nothing was replaced`,
    });
  }
  try {
    const ready = readyFrom(staging, { from: previous, parts: parts.value, move: duplicateEntry });
    return ok(trialForLinks(ready, realpathSync(`${previous}/..`), staging));
  } catch (error: unknown) {
    return err(notReady(error));
  }
}

export type { ReadyBuild };
export { readyKept, unpackRelease };
