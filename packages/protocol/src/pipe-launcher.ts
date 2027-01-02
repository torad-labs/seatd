import { COMPILED_MODULE_ROOT, isMulticallBinary } from "./compiled-program.ts";
import { SEATD_VARIABLE } from "./seatd-variables.ts";
import type { Environment } from "./variable-names.ts";

/* Where a seatd program that starts others finds `seatd-pipe`, the one way it starts them. */

/** What a launcher reads for itself: where it may keep a journal, and which pipe it runs in. */
const LAUNCHER_VARIABLES: readonly string[] = [
  "PATH",
  "HOME",
  "TMPDIR",
  "XDG_STATE_HOME",
  SEATD_VARIABLE.pipeParentSource.current,
];

function launcherCommand(execPath: string, env: Environment): readonly string[] {
  const named = env[SEATD_VARIABLE.managedLauncher.current];
  if (named !== undefined) {
    return [named];
  }
  if (!import.meta.path.startsWith(COMPILED_MODULE_ROOT)) {
    // A launcher starts in other people's folders, whose .env and bunfig.toml are theirs, as a compiled one never reads
    // either: this tree's own config is the one it reads.
    const tree = `${import.meta.dir}/../../..`;
    return [
      execPath,
      `--config=${tree}/bunfig.toml`,
      "--no-install",
      "--no-env-file",
      `${tree}/apps/pipe/src/main.ts`,
    ];
  }
  if (isMulticallBinary()) {
    return [execPath, "pipe"];
  }
  return [`${execPath.slice(0, execPath.lastIndexOf("/"))}/seatd-pipe`];
}

/** Where a launcher that is told no folder keeps its journals, besides the home: every place it may choose. */
function ownFolders(env: Environment, uid: number | undefined): readonly string[] {
  const folders = [`/tmp/seatd-pipes-${uid}`];
  const state = env.XDG_STATE_HOME;
  if (state?.startsWith("/") === true) {
    folders.push(`${state}/.seatd-pipes`);
  }
  return folders;
}

interface FoundLauncher {
  readonly command: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly folders: readonly string[];
  readonly journalBytes?: string;
}

/**
 * The launcher of the same build as the program that asks, as the command that runs it: the one the environment names
 * as the daemon's, or else this executable's own, the one installed beside it, or this source tree's.
 */
function pipeLauncher({
  execPath,
  env,
  uid,
}: {
  readonly execPath: string;
  readonly env: Environment;
  readonly uid: number | undefined;
}): FoundLauncher {
  const own = LAUNCHER_VARIABLES.flatMap((name): [string, string][] => {
    const value = env[name];
    if (value === undefined) {
      return [];
    }
    return [[name, value]];
  });
  const journalBytes = env[SEATD_VARIABLE.pipeJournalBytes.current];
  return {
    command: launcherCommand(execPath, env),
    env: Object.fromEntries(own),
    folders: ownFolders(env, uid),
    ...(journalBytes !== undefined && journalBytes !== "" && { journalBytes }),
  };
}

export { pipeLauncher };
