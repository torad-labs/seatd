import { realpathSync } from "node:fs";
import type { SelfCommand } from "@seatd/pipe-plan/local-plan";

declare const SEATD_MULTICALL: boolean | undefined;

/** Where a compiled program's own modules sit inside its executable, as the daemon's own-build tells it too. */
const COMPILED_MODULE_ROOT = "/$bunfs/";
const SOURCE_MAIN_FROM_HERE = "../../main.ts";
/** What Linux appends to `/proc/<pid>/exe` once the running executable has been unlinked or replaced on disk. */
const DELETED_SUFFIX = " (deleted)";

function isMulticallBinary(): boolean {
  return typeof SEATD_MULTICALL === "boolean" && SEATD_MULTICALL;
}

const UNRESOLVABLE_PATH_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "ENOTDIR",
  "ELOOP",
  "EACCES",
  "EPERM",
  "ENAMETOOLONG",
]);

function isUnresolvablePathError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    UNRESOLVABLE_PATH_CODES.has(error.code)
  );
}

/**
 * The file `path` names, with its links followed, so a linked launcher runs itself by the file it is. A path
 * that has gone, as a deleted binary's, answers as it stands: the launch then fails at the start itself, never
 * here, where the command is only being named.
 */
function resolvedPathOf(path: string): string {
  try {
    return realpathSync(path);
  } catch (error: unknown) {
    if (isUnresolvablePathError(error)) {
      return path;
    }
    throw error;
  }
}

/**
 * The file `path` names, with its links followed, so a linked launcher runs itself by the file it is. When `path`
 * carries Linux's `" (deleted)"` suffix after an atomic rename-over, resolves the underlying install path instead
 * so a process that outlives the replaced binary can still invoke the installed file. A path that has gone answers
 * as it stands: the launch then fails at the start itself, never here, where the command is only being named.
 */
function installedPathOf(path: string): string {
  try {
    return realpathSync(path);
  } catch (error: unknown) {
    if (!isUnresolvablePathError(error)) {
      throw error;
    }
    if (path.endsWith(DELETED_SUFFIX)) {
      return resolvedPathOf(path.slice(0, -DELETED_SUFFIX.length));
    }
    return path;
  }
}

/** The executable and any script or applet word needed to run this launcher's own translator. */
function selfCommandOf(facts: {
  readonly execPath: string;
  readonly sourceMain?: string | undefined;
  readonly linuxLauncherPid?: number | undefined;
  readonly isMulticall?: boolean | undefined;
}): SelfCommand {
  if (facts.sourceMain !== undefined) {
    const leadingArgs = [facts.sourceMain];
    if (facts.linuxLauncherPid !== undefined) {
      return { path: `/proc/${facts.linuxLauncherPid}/exe`, leadingArgs };
    }
    let path = facts.execPath;
    if (path.endsWith(DELETED_SUFFIX)) {
      path = installedPathOf(path);
    }
    return { path, leadingArgs };
  }
  if (facts.linuxLauncherPid !== undefined) {
    let leadingArgs: readonly string[] = [];
    if (facts.isMulticall === true) {
      leadingArgs = ["pipe"];
    }
    return { path: `/proc/${facts.linuxLauncherPid}/exe`, leadingArgs };
  }
  const resolved = installedPathOf(facts.execPath);
  const basename = resolved.slice(resolved.lastIndexOf("/") + 1);
  let leadingArgs: readonly string[] = [];
  if (facts.isMulticall === true && basename !== "seatd-pipe") {
    leadingArgs = ["pipe"];
  }
  return { path: resolved, leadingArgs };
}

function ownSourceMain(): string | undefined {
  if (!import.meta.dir.startsWith(COMPILED_MODULE_ROOT)) {
    return `${import.meta.dir}/${SOURCE_MAIN_FROM_HERE}`;
  }
  return undefined;
}

/**
 * This process as a command to run again. From source the executable is Bun, so the entry it was started on
 * follows as a leading word; compiled, it is the executable itself (passing `"pipe"` when compiled into the
 * multi-call `seatd` binary and invoked via `/proc/<pid>/exe` or `seatd`).
 */
function ownSelfCommand(linuxLauncherPid: number | undefined): SelfCommand {
  return selfCommandOf({
    execPath: process.execPath,
    linuxLauncherPid,
    sourceMain: ownSourceMain(),
    isMulticall: isMulticallBinary(),
  });
}

/**
 * This process as an on-disk command that remains valid after this process exits (stripping Linux's `" (deleted)"`
 * suffix so an atomic rename-over replacement at the install path is reached), never `/proc/<pid>/exe`.
 */
function ownSurvivingSelfCommand(): SelfCommand {
  return selfCommandOf({
    execPath: process.execPath,
    sourceMain: ownSourceMain(),
    isMulticall: isMulticallBinary(),
  });
}

export { ownSelfCommand, ownSurvivingSelfCommand, selfCommandOf };
