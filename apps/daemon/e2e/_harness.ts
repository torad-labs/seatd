import { createSeatdClient, type SeatdClient } from "@seatd/client/seatd-client";
import { buildTokenFrame } from "@seatd/protocol/frame-builders";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { Result } from "@seatd/protocol/protocol-result";
import { createSimBackend, type SimScript, type SimTurn } from "#adapters/sim-backend/sim-backend.adapter.ts";
import { claudeProjectSlug } from "#adapters/transcripts/_claude-project-slug.ts";
import { createTestRoot, type TestRoot, type TestRootOptions } from "#composition/test-root.ts";
import type { ProcessSpec, SeatLauncher } from "#features/seats/seat-launcher.port.ts";
import type { AbsolutePath } from "#kernel/absolute-path.ts";
import { prepareHomeFolders } from "./_daemon-home.ts";
import { connectHostWhenReady, watchExit } from "./_host-ready.ts";
import { objectOf, textFieldOf } from "./_json-reading.ts";
import { createRawPayloads, frameObject, framePayload } from "./_raw-frames.ts";
import { realSeatScript } from "./_real-seat-script.ts";
import { createRecordingSink, type RecordingSink, recordSpawns } from "./_recorded-process.ts";

/** How many slices `drive` gives a promise to settle, and how far each slice moves the manual clock. */
const MAX_DRIVE_SLICES = 20_000;
const DRIVE_SLICE_MS = 20;

/** The pid the test root's own sim backend gives its first seat. */
const TEST_ROOT_FIRST_PID = 900_000_000;

/** Removes a home's folder and everything under it. */
async function removeFolder(dir: string): Promise<void> {
  await Bun.spawn(["rm", "-rf", dir]).exited;
}

/** One daemon home on disk: its root folder, and a bin folder holding a fake `claude`. */
export interface DaemonHome {
  readonly dir: string;
  readonly rootDir: AbsolutePath;
  readonly providerBinDir: AbsolutePath;
  remove(): Promise<void>;
}

/** A booted test daemon and the host client connected to it. */
export interface BootedDaemon {
  readonly home: DaemonHome;
  readonly root: TestRoot;
  readonly host: SeatdClient;
  readonly hostToken: string;
  /** The daemon's life; settles with its exit code. */
  readonly exited: Promise<number>;
  /** Raises SIGTERM, drives the manual clock until the daemon exits, and disposes the root. */
  stop(): Promise<number>;
  /** Connects another client with the given token, or throws with the failure. */
  connect(token: string): Promise<SeatdClient>;
}

/** A test daemon's substituted edges and runtime settings. */
export interface BootOptions
  extends Pick<
    TestRootOptions,
    | "logger"
    | "resumeAfterDrain"
    | "userManager"
    | "bootId"
    | "machine"
    | "execPolicy"
    | "scopes"
    | "clockStartMs"
    | "activityHistoryEntries"
    | "maxSeats"
    | "attemptLimits"
    | "taskSignalStallMs"
    | "processObserver"
    | "inboxListener"
  > {
  readonly launcher?: TestRootOptions["launcher"];
  scriptFor?(spec: ProcessSpec): SimScript;
  readonly storage?: "memory" | "sqlite-in-memory" | "sqlite-file";
  /** The harness profiles configuration adds, as `SEATD_HARNESS_PROFILES` carries them. */
  readonly harnessProfiles?: string;
  /** The home folder the harnesses keep their transcripts under. */
  readonly transcriptHomeDir?: AbsolutePath;
  /** The client roles configured, as `SEATD_ROLES` names them. */
  readonly roles?: readonly string[];
  /** When supplied, these test extensions replace the compiled-in extensions. */
  readonly extensions?: TestRootOptions["extensions"];
  /** The terminal holder the seats run in, shared by the daemons a test boots over one home. Default: none. */
  readonly holder?: TestRootOptions["holder"];
}

/**
 * A fresh home under /tmp. The folders are made through the host-files adapter, the one place
 * node:fs may be touched; the harness itself only ever holds paths.
 */
export async function makeHome(): Promise<DaemonHome> {
  const folders = prepareHomeFolders();
  // Sim programs still have the executable permission PATH lookup requires.
  await Bun.write(`${folders.providerBinDir}/claude`, "");
  await Bun.spawn(["chmod", "755", `${folders.providerBinDir}/claude`]).exited;
  return { ...folders, remove: (): Promise<void> => removeFolder(folders.dir) };
}

/** A home whose `claude` is a real shell script, for a seat on a real PTY. */
export interface RealDaemonHome extends DaemonHome {
  /**
   * The file the script makes once it has turned echo off. A key written to the PTY before that is
   * echoed onto the screen, so a test writes once this file exists.
   */
  readonly seatReadyPath: string;
}

export async function makeRealHome(): Promise<RealDaemonHome> {
  const folders = prepareHomeFolders();
  const seatReadyPath = `${folders.dir}/seat-ready`;
  await Bun.write(`${folders.providerBinDir}/claude`, realSeatScript(seatReadyPath));
  await Bun.spawn(["chmod", "755", `${folders.providerBinDir}/claude`]).exited;
  return { ...folders, seatReadyPath, remove: (): Promise<void> => removeFolder(folders.dir) };
}

/**
 * Advances the manual clock in slices, yielding to real I/O between them, until the promise
 * settles. Anything the daemon waits on by time — a kill grace, a submit poll, a drain deadline —
 * completes under this drive; anything waiting on a frame change completes on the yields.
 */
export async function drive<T>(root: TestRoot, pending: Promise<T>): Promise<T> {
  let isSettled = false;
  const markSettled = (): void => {
    isSettled = true;
  };
  void pending.then(markSettled, markSettled);
  for (let slice = 0; slice < MAX_DRIVE_SLICES; slice += 1) {
    if (isSettled) {
      break;
    }
    root.clock.advance(DRIVE_SLICE_MS);
    await Bun.sleep(1);
  }
  if (!isSettled) {
    throw new Error("the daemon did not settle under the manual clock");
  }
  return pending;
}

/** Boots a daemon over a home and connects the host client once its token is published. */
export async function bootDaemon(home: DaemonHome, options: BootOptions = {}): Promise<BootedDaemon> {
  const root = await createTestRoot({
    rootDir: home.rootDir,
    providerBinDir: home.providerBinDir,
    ...options,
  });
  const exited = root.run();
  const bootExitOf = watchExit(exited);
  const { host, token: hostToken } = await connectHostWhenReady(root, bootExitOf);
  let stopped: Promise<number> | undefined;
  return {
    home,
    root,
    host,
    hostToken,
    exited,
    connect: async (token: string): Promise<SeatdClient> =>
      unwrap(await createSeatdClient({ socketPath: root.config.socketPath, token })),
    stop: (): Promise<number> => {
      stopped ??= (async (): Promise<number> => {
        host.close();
        if (bootExitOf() === undefined) {
          root.signals.raise("SIGTERM");
        }
        const code = await drive(root, exited);
        await root[Symbol.asyncDispose]();
        return code;
      })();
      return stopped;
    },
  };
}

/**
 * What the PTY edge saw, per seat: the spec of every start, the text typed into it, the screen's
 * replies to it, the signals sent to it and the sizes its terminal was set to, each in order. The sim
 * backend plays its script whatever bytes a caller sends and ignores a resize, so a test reads what
 * reached the seat here.
 */
export type Recording = RecordingSink;

export function createRecording(): Recording {
  return createRecordingSink();
}

/** The spec the seat was most recently started with. */
export function lastSpecOf(recording: Recording, seat: string): ProcessSpec {
  const found = recording.specs.filter((spec) => spec.env.TORAD_SEAT === seat).at(-1);
  if (found === undefined) {
    throw new Error(`seat ${seat} was never started`);
  }
  return found;
}

export interface RecordingLauncherOptions {
  scriptFor(spec: ProcessSpec): SimScript;
  /** The pid the first seat gets; the test root's own sim backend starts at 900000000. */
  readonly firstPid?: number;
}

/** The sim backend with a recorder around each process it starts. */
export function recordingLauncher(
  recording: Recording,
  options: RecordingLauncherOptions,
): NonNullable<TestRootOptions["launcher"]> {
  return (): SeatLauncher =>
    recordSpawns(
      createSimBackend({ scriptFor: options.scriptFor, firstPid: options.firstPid ?? TEST_ROOT_FIRST_PID }),
      recording,
    );
}

/**
 * A sim script from plain output lines: each write a caller makes plays the next line, and a terminal reply plays
 * none. With `start`, the seat has drawn that screen before anything is written to it, as a program does once it is up.
 */
export function scriptOf(outputs: readonly string[], start?: string): (spec: ProcessSpec) => SimScript {
  return () => {
    const turns: SimTurn[] = outputs.map((output) => ({
      output: new TextEncoder().encode(output),
      exitCode: undefined,
    }));
    if (start === undefined) {
      return { turns };
    }
    return { start: new TextEncoder().encode(start), turns };
  };
}

/**
 * Where Claude keeps one session's transcript: `<home>/.claude/projects/<slug>/<sessionId>.jsonl` (`claudeProjectSlug`).
 * Spelled out here rather than taken from the daemon, so a drift in the daemon's layout fails a test.
 */
export function claudeTranscriptPath(session: {
  readonly transcriptHome: string;
  readonly workDir: string;
  readonly sessionId: string;
}): string {
  return `${session.transcriptHome}/.claude/projects/${claudeProjectSlug(session.workDir)}/${session.sessionId}.jsonl`;
}

/**
 * The session a fresh claude start pinned its seat to: the value after `--session-id` in the args the
 * seat was spawned with (docs/cli-reference.md §2.4). Read from the PTY edge, never from the daemon's
 * store, so a pin that is passed but not recorded, or recorded but not passed, fails a test.
 */
export function pinnedSessionOf(spec: ProcessSpec): string {
  const flag = spec.args.indexOf("--session-id");
  let sessionId: string | undefined;
  if (flag !== -1) {
    sessionId = spec.args[flag + 1];
  }
  if (sessionId === undefined) {
    throw new Error(`the seat was not started with --session-id: ${JSON.stringify(spec.args)}`);
  }
  return sessionId;
}

/** Unwraps a client result, failing the test with the daemon's own refusal. */
export function unwrap<T, E>(result: Result<T, E>): T {
  if (!result.ok) {
    throw new Error(`expected a value, got ${JSON.stringify(result.error)}`);
  }
  return result.value;
}

/** The refusal of a client result, failing the test when the call succeeded or died otherwise. */
export function refusalOf<T>(result: Result<T, { readonly kind: string }>): {
  error: string;
  reason: string;
} {
  if (result.ok) {
    throw new Error("expected a refusal, got a value");
  }
  const failure = result.error;
  const error = textFieldOf(failure, "error");
  if (failure.kind !== "refused" || error === undefined) {
    throw new Error(`expected a daemon refusal, got ${JSON.stringify(result.error)}`);
  }
  return { error, reason: textFieldOf(failure, "reason") ?? "" };
}

/**
 * A connection that speaks raw frames, for the wire shapes the client library will not produce:
 * malformed payloads and unregistered verbs. Replies and events arrive in wire order; `next` reads
 * them one at a time, and `nextPayload` reads the next one as the text the daemon framed, for a test
 * that pins its bytes.
 */
export interface RawConnection {
  /** The hello's payload, as the daemon framed it. */
  readonly helloPayload: string;
  sendPayload(payload: string): void;
  send(object: JsonObject): void;
  next(): Promise<JsonObject>;
  nextPayload(): Promise<string>;
  close(): void;
}

export async function connectRaw(socketPath: string, token: string): Promise<RawConnection> {
  const payloads = createRawPayloads();
  const socket = await Bun.connect({
    unix: socketPath,
    socket: {
      data(_peer: Bun.Socket<undefined>, chunk: Uint8Array): void {
        payloads.accept(chunk);
      },
    },
  });
  const send = (object: JsonObject): void => {
    socket.write(frameObject(object));
  };
  send(buildTokenFrame(token));
  const helloPayload = await payloads.next();
  if (objectOf(helloPayload).ok !== true) {
    socket.terminate();
    throw new Error(`the raw handshake was refused: ${helloPayload}`);
  }
  return {
    helloPayload,
    sendPayload: (payload: string): void => {
      socket.write(framePayload(payload));
    },
    send,
    next: async (): Promise<JsonObject> => objectOf(await payloads.next()),
    nextPayload: (): Promise<string> => payloads.next(),
    close: (): void => {
      socket.terminate();
    },
  };
}
