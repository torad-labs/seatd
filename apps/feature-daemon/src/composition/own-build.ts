import { PLACEMENT_VARIABLES, placedScopeOf } from "@seatd/host/scope-variables";
import { type BuildIdentity, ownBuildIdentity, starterBuildEntry } from "@seatd/protocol/build-identity";
import { ROOT_VARIABLE } from "@seatd/protocol/root-folder";
import { DATABASE_CHECKPOINT_FLAG } from "#adapters/sqlite/database-checkpoint-child.adapter.ts";
import { SEAT_READER_FLAG } from "#adapters/transcripts/seat-reader-child.adapter.ts";
import type { AbsolutePath } from "#kernel/absolute-path.ts";
import type { ChildLaunch } from "#kernel/child-launch.ts";
import { isScopeOfRoot, parseScopeName, type ScopeRoot } from "#kernel/scope-name.ts";

declare const SEATD_MULTICALL: boolean | undefined;

/*
 * How the daemon starts a program of its own build: run compiled, the program's executable beside the daemon's, or
 * the multi-call `seatd` binary itself with its applet subcommand; run from source, Bun on the program's entry in the
 * source tree.
 */

/** A compiled daemon's own modules sit under this root inside its executable. */
const COMPILED_MODULE_ROOT = "/$bunfs/";
/** The source tree's apps folder, from this file's folder. */
const APPS_FROM_HERE = "../../..";
const STANDALONE_DAEMON_NAME = "seatd-daemon";

/** This daemon's build, which `builds` answers, its `--version` prints and its seat readers are told. */
const DAEMON_BUILD: BuildIdentity = ownBuildIdentity(Bun.version);

function isMulticallBinary(): boolean {
  return typeof SEATD_MULTICALL === "boolean" && SEATD_MULTICALL;
}

/** A program of the daemon's build. */
interface OwnProgram {
  /** Its executable beside a standalone compiled daemon, or undefined when it is the daemon's own executable. */
  readonly executable: string | undefined;
  /** Its subcommand on the multi-call `seatd` binary. */
  readonly multicallSubcommand: string;
  /** Its entry in the source tree, from the apps folder. */
  readonly sourceEntry: string;
  readonly args: readonly string[];
  /** The daemon's variables it is not given. */
  readonly without: readonly string[];
}

/** The daemon's own executable, which a flag makes one of its helpers. */
const OWN_DAEMON: Pick<OwnProgram, "executable" | "multicallSubcommand" | "sourceEntry"> = {
  executable: undefined,
  multicallSubcommand: "daemon",
  sourceEntry: "feature-daemon/src/main.ts",
};

interface OwnBuildRuntime {
  readonly execPath: string;
  readonly moduleDir: string;
  readonly isMulticall: boolean;
}

function ownCommandOf(program: OwnProgram, runtime: OwnBuildRuntime): string[] {
  const { execPath: daemon, moduleDir, isMulticall } = runtime;
  if (!moduleDir.startsWith(COMPILED_MODULE_ROOT)) {
    return [daemon, `${moduleDir}/${APPS_FROM_HERE}/${program.sourceEntry}`, ...program.args];
  }
  const basename = daemon.slice(daemon.lastIndexOf("/") + 1);
  if (isMulticall && basename !== STANDALONE_DAEMON_NAME) {
    return [daemon, program.multicallSubcommand, ...program.args];
  }
  if (program.executable === undefined) {
    return [daemon, ...program.args];
  }
  return [`${daemon.slice(0, daemon.lastIndexOf("/"))}/${program.executable}`, ...program.args];
}

/**
 * The placement this daemon's holder is not started with. A daemon started by hand inside a seat of its own root
 * carries that seat's scope, and a holder it handed the scope to would be taken for one of the seat's processes, and
 * end with the seat every other seat it holds. A seat of another root is that root's to end, with all that was started
 * in it, so its placement is passed on.
 */
function placementWithheld(root: ScopeRoot): readonly string[] {
  const placed = placedScopeOf(new Map(Object.entries(Bun.env)));
  if (placed === undefined) {
    return [];
  }
  const scope = parseScopeName(placed);
  if (scope.ok && isScopeOfRoot(scope.value, root)) {
    return PLACEMENT_VARIABLES;
  }
  return [];
}

/** How a program of the daemon's own starts: with the daemon's environment, less what the program names. */
function launchOf(program: OwnProgram): ChildLaunch {
  const without = new Set(program.without);
  const env = Object.fromEntries(
    Object.entries(Bun.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined && !without.has(entry[0]),
    ),
  );
  const command = ownCommandOf(program, {
    execPath: process.execPath,
    moduleDir: import.meta.dir,
    isMulticall: isMulticallBinary(),
  });
  return { command, env };
}

/**
 * The terminal holder (`seatd-holder` or `seatd holder`), told the root as this daemon found it, under the root's
 * current name alone, so it never reads a former one first. `withheld` are the daemon's variables it does not get.
 */
function holderLaunch(rootDir: AbsolutePath, withheld: readonly string[]): ChildLaunch {
  const launch = launchOf({
    executable: "seatd-holder",
    multicallSubcommand: "holder",
    sourceEntry: "terminal-holder/src/main.ts",
    args: [],
    without: [...ROOT_VARIABLE.former, ...withheld],
  });
  return { command: launch.command, env: { ...launch.env, [ROOT_VARIABLE.current]: rootDir } };
}

/**
 * The seat reader: the daemon's own executable with SEAT_READER_FLAG, told this daemon's build, since an install can
 * replace that executable while the daemon runs. The holder is not told: its welcome names its build. It keeps any
 * placement the daemon has, since session containment spares what the daemon started and it ends with the daemon.
 */
function seatReaderLaunch(managerVariables: readonly string[]): ChildLaunch {
  const launch = launchOf({ ...OWN_DAEMON, args: [SEAT_READER_FLAG], without: managerVariables });
  const [variable, build] = starterBuildEntry(DAEMON_BUILD);
  return { command: launch.command, env: { ...launch.env, [variable]: build } };
}

/** A checkpoint of the daemon's database: the daemon's own executable with DATABASE_CHECKPOINT_FLAG and its path. */
function databaseCheckpointLaunch(
  databasePath: AbsolutePath,
  managerVariables: readonly string[],
): ChildLaunch {
  return launchOf({
    ...OWN_DAEMON,
    args: [DATABASE_CHECKPOINT_FLAG, databasePath],
    without: managerVariables,
  });
}

export {
  DAEMON_BUILD,
  databaseCheckpointLaunch,
  holderLaunch,
  ownCommandOf,
  placementWithheld,
  seatReaderLaunch,
};
