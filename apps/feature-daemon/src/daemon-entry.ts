import { socketPathBytesOf } from "@seatd/host/host-platform";
import { createProcessSignals } from "@seatd/host/posix/process-signals.adapter";
import { isVersionAsked, starterMismatch, versionText } from "@seatd/protocol/build-identity";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { findLegacyProof } from "#adapters/host-files/root-folder.adapter.ts";
import { findUserRuntimeDir } from "#adapters/host-files/user-runtime-dir.adapter.ts";
import {
  DATABASE_CHECKPOINT_FLAG,
  runDatabaseCheckpoint,
} from "#adapters/sqlite/database-checkpoint-child.adapter.ts";
import { createProcessObserver } from "#adapters/transcripts/process-observation.adapter.ts";
import { runSeatReader, SEAT_READER_FLAG } from "#adapters/transcripts/seat-reader-child.adapter.ts";
import { loadDaemonConfig } from "#composition/daemon-config.ts";
import { finishDaemon } from "#composition/daemon-finish.ts";
import { createDaemonRoot, type DaemonRootParts } from "#composition/daemon-root.ts";
import { DAEMON_BUILD } from "#composition/own-build.ts";
import { platformHost, seatReaderHost } from "#composition/platform.ts";

function messageOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

/** The edges a caller may give in place of the daemon's own, as the root takes them: all but the host the entry reads. */
type EntryParts = Omit<DaemonRootParts, "host">;

async function runDaemon(parts: EntryParts): Promise<never> {
  let config: ReturnType<typeof loadDaemonConfig>;
  const uid = process.getuid?.();

  function findRuntimeDirOfUser(): string | undefined {
    if (uid === undefined) {
      return undefined;
    }
    return findUserRuntimeDir(uid);
  }

  let host: ReturnType<typeof platformHost>;
  try {
    host = platformHost();
    config = loadDaemonConfig({
      env: Bun.env,
      pid: process.pid,
      cwd: process.cwd(),
      execPath: process.execPath,
      hostMemoryBytes: host.machine.memoryBytes(),
      serviceManager: host.managerOf(Bun.env),
      socketPathBytes: socketPathBytesOf(host.platform),
      findLegacyProof,
      findUserRuntimeDir: findRuntimeDirOfUser,
    });
  } catch (configError) {
    console.error(`seatd: ${messageOf(configError)}`);
    process.exit(1);
  }
  const service = host.serviceOf({
    env: Bun.env,
    pid: process.pid,
    notificationTimeoutMs: config.notificationTimeoutMs,
  });

  let root: Awaited<ReturnType<typeof createDaemonRoot>>;
  try {
    root = await createDaemonRoot(config, { ...parts, host: { ...host, service } });
  } catch (buildError) {
    console.error(`seatd: ${messageOf(buildError)}`);
    process.exit(1);
  }
  let exitCode = 1;
  try {
    exitCode = await root.run();
  } catch (runError) {
    await root[Symbol.asyncDispose]();
    throw runError;
  }
  process.exit(await finishDaemon(root, exitCode, (line) => console.error(line)));
}

const USAGE_EXIT = 64;
const HELP_EXIT = 0;
const HELP_WORDS: ReadonlySet<string> = new Set(["--help", "-h"]);
const USAGE = `usage: seatd-daemon [--version | --external-workflows]
  the seatd daemon, which the service manager runs: seatd.service on Linux, the launchd job ai.torad.seatd on a Mac. It
  uses --external-workflows only while a separate legacy coordinator owns the workflow store. Otherwise,
  its environment configures it, ${SEATD_VARIABLE.root.current} naming its root folder (default: ~/.torad where a daemon
  has run, else $XDG_STATE_HOME/seatd). Started with no ${SEATD_VARIABLE.root.current} it serves that default root, so a daemon of its own,
  as a test's, is started with ${SEATD_VARIABLE.root.current} set to a folder of its own.
  --version prints its version and which build it is.
  The seatd command talks to a running daemon: seatd --help.`;

function usageExitOf(words: readonly string[]): typeof HELP_EXIT | typeof USAGE_EXIT {
  if (words.length === 1 && HELP_WORDS.has(words[0] ?? "")) {
    console.log(USAGE);
    return HELP_EXIT;
  }
  console.error(`seatd-daemon: takes no arguments, and was given ${JSON.stringify(words)}\n${USAGE}`);
  return USAGE_EXIT;
}

async function runDaemonEntry(words: readonly string[], parts: EntryParts = {}): Promise<void> {
  if (words[0] === SEAT_READER_FLAG) {
    // An install replaces the executable a running daemon starts its seat readers from, so the reader can be the
    // new build while the daemon is the old one: its log says so.
    const mismatch = starterMismatch({
      program: "this seat reader",
      own: DAEMON_BUILD,
      given: Bun.env[SEATD_VARIABLE.starterBuild.current],
    });
    if (mismatch !== undefined) {
      // Not `Bun.stderr.write`, which rejects once the daemon's terminal has closed and would keep the reader from
      // starting.
      console.error(`seatd: ${mismatch}`);
    }
    runSeatReader((containment) => createProcessObserver(seatReaderHost(containment)));
    return;
  }
  const [flag, databasePath] = words;
  if (flag === DATABASE_CHECKPOINT_FLAG && databasePath !== undefined) {
    runDatabaseCheckpoint(databasePath, createProcessSignals({ facts: platformHost().facts }));
    return;
  }
  if (words.length === 0) {
    await runDaemon(parts);
    return;
  }
  if (isVersionAsked(words)) {
    await Bun.stdout.write(versionText(DAEMON_BUILD, undefined));
    return;
  }
  process.exit(usageExitOf(words));
}

export { runDaemonEntry };
