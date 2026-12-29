import type { Presence } from "@seatd/host/process-signals.port";
import type { SelfCommand } from "@seatd/pipe-plan/local-plan";
import { type Recording, readyRunIn, recordingOf, writeReadyFiles } from "./_pipe-escape-recording.ts";
import { ESCAPE_MARKER, type EscapeEnv } from "./pipe-escape.policy.ts";
import type { PipeEscapeDeps } from "./pipe-escape.service.ts";
import { type HandoffClaim, handoffFileOf } from "./pipe-escape-handoff.policy.ts";
import type { EscapedRun, EscapeSpawnEnd } from "./pipe-escape-watch.service.ts";

/*
 * The escape's edges, faked for its service tests: the status text, the PATH look, the bus sockets, the hand-off
 * folder's files, the signals and the spawn, each built over the recording in `_pipe-escape-recording.ts`,
 * where the child lifecycle and the runner's end are separate events. Reading claims nothing, a refused
 * hand-off stays for the launcher to claim, and a ready write replaces what stood there, as rename does.
 */

const WITH_BIT = "Name:\tseatd-pipe\nNoNewPrivs:\t1\n";
const WITHOUT_BIT = "Name:\tseatd-pipe\nNoNewPrivs:\t0\n";
// An all-capitals stand-in, which is how the organisation's credential scan tells a placeholder from a key.
const SECRET = "FAKE_DESKTOP_KEY_VALUE";
const ARGS = ["--program", "desktop", "/opt/claude", "hello $WORLD"];
const LAUNCHER_PID = 4321;
const UNIT = `seatd-pipe-${LAUNCHER_PID}`;
const ESCAPED_EXIT = 7;
const CHILD_FAILURE_EXIT = 1;
const MANAGER_SOCKET_EXIT = 3;
const SIGTERM_EXIT = 143;
const SIGKILL_EXIT = 137;
const SIGINT_EXIT = 130;
const SIGHUP_EXIT = 129;
const SIGQUIT_EXIT = 131;
const UNCLAIMED_EXIT = 1;
/** The start of the life a ready file this edge writes names beside its pid. */
const READY_START = 5_550_002;
const RUNTIME_DIR = "/run/user/1000";
const BUS_SOCKET = `${RUNTIME_DIR}/bus`;
const MANAGER_SOCKET = `${RUNTIME_DIR}/systemd/private`;
const HANDOFF_DIR = `${RUNTIME_DIR}/seatd-pipe-escape-fake`;
const SIGNAL_EXITS = new Map([
  ["SIGTERM", SIGTERM_EXIT],
  ["SIGKILL", SIGKILL_EXIT],
  ["SIGINT", SIGINT_EXIT],
  ["SIGHUP", SIGHUP_EXIT],
  ["SIGQUIT", SIGQUIT_EXIT],
]);

type EnvEntry = readonly [string, string | undefined];

function envOf(entries: readonly EnvEntry[]): EscapeEnv {
  return Object.fromEntries(entries);
}

function defaultEnvOf(): EscapeEnv {
  return envOf([
    ["XDG_RUNTIME_DIR", RUNTIME_DIR],
    ["SECRET_KEY", SECRET],
  ]);
}

interface EdgeOptions {
  readonly isLinux?: boolean;
  readonly pid?: number;
  readonly status?: string;
  readonly hasStatus?: boolean;
  readonly hasSystemdRun?: boolean;
  readonly sockets?: ReadonlySet<string>;
  readonly exitCode?: number;
  /** The signal that ended the `systemd-run` process itself, when a test means that to have happened. */
  readonly spawnSignal?: string;
  readonly spawnError?: Error;
  readonly env?: EscapeEnv;
  /** Whether an immediately exiting runner completes a full child run first. */
  readonly isReadyAtSpawn?: boolean;
  readonly isSpawnHeld?: boolean;
  readonly canCreateDir?: boolean;
  readonly canWriteHandoff?: boolean;
  readonly canWriteReady?: boolean;
  readonly handoffText?: string;
  readonly isHandoffRefused?: boolean;
  /** A competing launcher unlinks just before the marked child's own claim. */
  readonly isClaimLost?: boolean;
  readonly hasClaimError?: boolean;
  /** A recording to build over, so a second run can be played against the first one's folder. */
  readonly recording?: Recording;
}

/** What a test drives and reads back: the recording, and the deps built over it. */
interface Edge extends Recording {
  readonly deps: PipeEscapeDeps;
}

type RunDeps = Pick<
  PipeEscapeDeps,
  "env" | "err" | "isLinux" | "isSocket" | "pid" | "readStatus" | "self" | "spawnEscape" | "systemdRunPath"
>;

type FolderDeps = Pick<
  PipeEscapeDeps,
  "claimHandoff" | "createHandoffDir" | "readHandoff" | "writeHandoff" | "writeReady"
>;

type WatchDeps = Pick<
  PipeEscapeDeps,
  | "clearEscapeMarker"
  | "guardStops"
  | "onSignal"
  | "presenceOf"
  | "readyRun"
  | "removeHandoffDir"
  | "restoreEnv"
  | "signalExit"
  | "signalRun"
  | "waitTick"
>;

function spawnEndOf(options: EdgeOptions): EscapeSpawnEnd {
  const exitCode = options.exitCode ?? 0;
  if (options.spawnSignal === undefined) {
    return { exitCode };
  }
  return { exitCode, signal: options.spawnSignal };
}

function spawnEscapeOf(options: EdgeOptions, recording: Recording): RunDeps["spawnEscape"] {
  const isReadyAtSpawn: boolean = options.isReadyAtSpawn ?? true;
  const isSpawnHeld: boolean = options.isSpawnHeld ?? false;
  return (argv: readonly string[], spawnEnv: Readonly<Record<string, string>>): Promise<EscapeSpawnEnd> => {
    recording.spawned.push({ argv, env: spawnEnv });
    recording.gate.markSpawned();
    if (isSpawnHeld === true) {
      return new Promise<EscapeSpawnEnd>((resolvePromise, rejectPromise) => {
        recording.gate.hold((): void => {
          if (options.spawnError !== undefined) {
            rejectPromise(options.spawnError);
            return;
          }
          resolvePromise(spawnEndOf(options));
        });
      });
    }
    if (options.spawnError !== undefined) {
      return Promise.reject(options.spawnError);
    }
    if (isReadyAtSpawn) {
      recording.childStarts();
      recording.childPublishesReady();
      recording.childClaims();
      recording.childEnds();
    }
    return Promise.resolve(spawnEndOf(options));
  };
}

function runDepsOf(options: EdgeOptions, recording: Recording): RunDeps {
  const { isLinux = true, status = WITH_BIT, sockets = new Set([BUS_SOCKET]) } = options;
  let systemdRun: string | undefined;
  if ((options.hasSystemdRun ?? true) === true) {
    systemdRun = "/usr/bin/systemd-run";
  }
  return {
    isLinux,
    env: options.env ?? defaultEnvOf(),
    pid: options.pid ?? LAUNCHER_PID,
    err: (line: string): void => {
      recording.lines.push(line);
    },
    self: (): SelfCommand => {
      recording.lookedAt.push("self");
      return { path: `/proc/${LAUNCHER_PID}/exe`, leadingArgs: [] };
    },
    readStatus: (): Promise<string | undefined> => {
      recording.lookedAt.push("status");
      if ((options.hasStatus ?? true) === true) {
        return Promise.resolve(status);
      }
      return Promise.resolve(undefined);
    },
    systemdRunPath: (): string | undefined => systemdRun,
    isSocket: (path: string): Promise<boolean> => {
      recording.lookedAt.push(path);
      return Promise.resolve(sockets.has(path));
    },
    spawnEscape: spawnEscapeOf(options, recording),
  };
}

function folderDepsOf(options: EdgeOptions, recording: Recording): FolderDeps {
  const canCreate: boolean = options.canCreateDir ?? true;
  const canWrite: boolean = options.canWriteHandoff ?? true;
  return {
    createHandoffDir: (prefix: string): string | undefined => {
      if (!canCreate) {
        return undefined;
      }
      const dir = `${prefix}fake`;
      recording.createdDirs.push(dir);
      return dir;
    },
    writeHandoff: (path: string, contents: string): boolean => {
      if (!canWrite || recording.files.has(path)) {
        return false;
      }
      recording.files.set(path, contents);
      recording.writtenHandoffs.push({ path, contents });
      return true;
    },
    readHandoff: (path: string): string | undefined => {
      if (options.isHandoffRefused === true) {
        return undefined;
      }
      return recording.files.get(path);
    },
    claimHandoff: (path: string): HandoffClaim => {
      if (options.hasClaimError === true) {
        return "failed";
      }
      if (recording.files.delete(path) && options.isClaimLost !== true) {
        return "claimed";
      }
      return "absent";
    },
    writeReady: (path: string, pid: number): boolean => {
      if ((options.canWriteReady ?? true) !== true) {
        return false;
      }
      recording.readyWrites.push({ path, pid });
      writeReadyFiles(recording, { path, pid, start: READY_START });
      return true;
    },
  };
}

function watchDepsOf(recording: Recording): WatchDeps {
  return {
    onSignal: recording.capture,
    signalRun: (run: EscapedRun, signal: string): void => {
      // As the adapter does: a run named by its pid alone is sent nothing.
      if (run.start !== undefined) {
        recording.killed.push({ pid: run.pid, signal });
      }
    },
    presenceOf: (run: EscapedRun): Presence => recording.presenceOf(run.pid),
    signalExit: (signal: string): number => SIGNAL_EXITS.get(signal) ?? SIGKILL_EXIT,
    waitTick: (): Promise<void> => recording.gate.parkTick(),
    guardStops: (): void => {
      recording.signalEvents.push("guard");
    },
    restoreEnv: (values: Readonly<Record<string, string>>): void => {
      recording.restored.push({ ...values });
    },
    clearEscapeMarker: (): void => {
      recording.markerClears.push(ESCAPE_MARKER);
    },
    readyRun: (path: string): EscapedRun | undefined => readyRunIn(recording, path),
    removeHandoffDir: (dir: string): void => {
      recording.removedDirs.push(dir);
      for (const path of [...recording.files.keys()]) {
        if (path.startsWith(`${dir}/`)) {
          recording.files.delete(path);
        }
      }
    },
  };
}

function edgeOf(options: EdgeOptions): Edge {
  const recording = options.recording ?? recordingOf();
  const env = options.env ?? defaultEnvOf();
  if (options.handoffText !== undefined) {
    recording.files.set(handoffFileOf(env[ESCAPE_MARKER] ?? ""), options.handoffText);
  }
  const deps: PipeEscapeDeps = {
    ...runDepsOf(options, recording),
    ...folderDepsOf(options, recording),
    ...watchDepsOf(recording),
  };
  return { ...recording, deps };
}

/** "waiting" on the event loop's next turn, to race a run that is to be still going by then. */
async function nextTurn(): Promise<"waiting"> {
  await Bun.sleep(0);
  return "waiting";
}

export type { Edge, EdgeOptions };
export {
  ARGS,
  CHILD_FAILURE_EXIT,
  ESCAPED_EXIT,
  edgeOf,
  envOf,
  HANDOFF_DIR,
  LAUNCHER_PID,
  MANAGER_SOCKET,
  MANAGER_SOCKET_EXIT,
  nextTurn,
  RUNTIME_DIR,
  SECRET,
  SIGKILL_EXIT,
  SIGTERM_EXIT,
  UNCLAIMED_EXIT,
  UNIT,
  WITHOUT_BIT,
};
