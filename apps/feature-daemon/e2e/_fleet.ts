import { createSeatdClient, type SeatdClient } from "@seatd/client/seatd-client";
import type { DeliveryStatusResult } from "@seatd/protocol/verb-results-messaging";
import { createTestRoot, type TestRoot } from "#composition/test-root.ts";
import { PASTE_CONFIRM_WINDOW_MS } from "#features/messaging/delivery.policy.ts";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import { awaitDelivery } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import { fleetSettingsOf } from "./_fleet-settings.ts";
import {
  createRecording,
  type DaemonHome,
  drive,
  makeHome,
  type Recording,
  type RecordingLauncherOptions,
  recordingLauncher,
  unwrap,
} from "./_harness.ts";
import { CLEAR_SCREEN } from "./_terminal-codes.ts";

/**
 * Shared setup for the fleet verbs over a booted daemon, through the real socket and the same
 * composition root the daemon runs. Only the PTY is a fake: sim seats play a script, and a recording
 * launcher around them keeps the spec each seat was started with and every byte typed into it.
 *
 * This legacy fleet fixture explicitly enables lifecycle wakes. A sim seat answers each write with
 * its next scripted turn. Every start types the configured wake turn first,
 * so a script's first turn is the wake's answer; a delivery then costs three more turns: the clear,
 * the echo of the pasted text, and the clear after Enter.
 */

/** How the manual clock is moved while a daemon boots, and how many handshakes are tried before giving up. */
const BOOT_SLICE_MS = 5;
const HOST_HANDSHAKE_ATTEMPTS = 2000;
/** The slice `advanceTo` moves the clock by, and the margin before a confirm window ends that it stops at. */
const ADVANCE_SLICE_MS = 500;
const BEFORE_WINDOW_END_MS = 1000;
/** The slice `advanceSlices` moves the clock by. */
const CLOCK_SLICE_MS = 20;
function absolute(raw: string): AbsolutePath {
  const parsed = parseAbsolutePath(raw);
  if (!parsed.ok) {
    throw new Error(`test path refused: ${raw}`);
  }
  return parsed.value;
}

interface HostConnection {
  readonly host: SeatdClient;
  readonly token: string;
}

/** The host token's connection, or undefined while the token is unpublished or the daemon does not answer yet. */
async function tryHostHandshake(root: TestRoot): Promise<HostConnection | undefined> {
  const file = Bun.file(root.config.hostTokenPath);
  if (!(await file.exists())) {
    return undefined;
  }
  const token = (await file.text()).trim();
  if (token.length === 0) {
    return undefined;
  }
  const connected = await createSeatdClient({ socketPath: root.config.socketPath, token });
  if (!connected.ok) {
    return undefined;
  }
  return { host: connected.value, token };
}

/** Reads the daemon's exit code once it has one, so a boot can tell the daemon died. */
function watchExit(exited: Promise<number>): () => number | undefined {
  let code: number | undefined;
  void exited.then((exitCode) => {
    code = exitCode;
  });
  return (): number | undefined => code;
}

async function connectHostWhenReady(
  root: TestRoot,
  exitCodeOf: () => number | undefined,
): Promise<HostConnection> {
  for (let attempt = 0; attempt < HOST_HANDSHAKE_ATTEMPTS; attempt += 1) {
    root.clock.advance(BOOT_SLICE_MS);
    const exitCode = exitCodeOf();
    if (exitCode !== undefined) {
      throw new Error(`the daemon exited during boot with code ${exitCode}`);
    }
    const connection = await tryHostHandshake(root);
    if (connection !== undefined) {
      return connection;
    }
    await Bun.sleep(1);
  }
  throw new Error("the daemon never answered a host handshake");
}

/** A daemon stopped once however many times it is asked to. */
function stopOnce(root: TestRoot, host: SeatdClient, exited: Promise<number>): () => Promise<number> {
  let stopped: Promise<number> | undefined;
  return (): Promise<number> => {
    stopped ??= (async (): Promise<number> => {
      host.close();
      root.signals.raise("SIGTERM");
      const code = await drive(root, exited);
      await root[Symbol.asyncDispose]();
      return code;
    })();
    return stopped;
  };
}

/** Boots a daemon over a home and connects the host once its token answers a handshake. */
async function bootFleet(home: DaemonHome, options: FleetBootOptions): Promise<FleetDaemon> {
  const recording = options.recording ?? createRecording();
  const root = await createTestRoot({
    rootDir: home.rootDir,
    providerBinDir: home.providerBinDir,
    launcher: recordingLauncher(recording, {
      scriptFor: options.scriptFor,
      firstPid: options.firstPid ?? FIRST_SIM_PID,
    }),
    storage: options.storage ?? "memory",
    resumeAfterDrain: options.resumeAfterDrain,
    ...fleetSettingsOf(options),
  });
  const exited = root.run();
  const { host, token } = await connectHostWhenReady(root, watchExit(exited));
  return {
    home,
    root,
    host,
    recording,
    exited,
    connect: async (): Promise<SeatdClient> =>
      unwrap(await createSeatdClient({ socketPath: root.config.socketPath, token })),
    stop: stopOnce(root, host, exited),
  };
}

/** A working folder for a seat, and the folder the harness transcripts live under. */
async function newFolders(home: DaemonHome): Promise<FleetFolders> {
  const workDir = `${home.dir}/work`;
  const transcriptHome = absolute(`${home.dir}/harness-home`);
  await Bun.spawn(["mkdir", "-p", workDir, transcriptHome]).exited;
  return { workDir, transcriptHome };
}

const WAKE_TURN = "seat lifecycle wake — reply ok\r";
/** What a submit types first: Ctrl-A, Ctrl-K, which wipe leftover input. */
const SUBMIT_CLEAR_KEYS = "\u0001\u000b";
/** The wake's answer, the clear, the echo of the stamped text, the clear after Enter. */
const DELIVERY_SCRIPT: readonly string[] = ["ok\r\n", CLEAR_SCREEN, "host: hello builder", CLEAR_SCREEN];
/** Terminal states of the delivery outbox. */
const TERMINAL_STATES = ["confirmed", "unverifiable", "failed"] as const;
/** What a wait for a delivery to be typed into the seat accepts: actuated, or already past it. */
const ACTUATED_OR_TERMINAL: readonly string[] = ["actuated", ...TERMINAL_STATES];
const FIRST_SIM_PID = 910_000;
/** The harness session a seat is declared with, which names its transcript file. */
const BUILDER_SESSION = "5d0c7a52-builder-a-session";
/** The shape of the session id a fresh claude start pins, the only shape claude's --session-id takes. */
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
/** Another seat's session in the same working folder. */
const NEIGHBOUR_SESSION = "9e41b3f0-neighbour-session";
/** How long a test that boots a daemon and drives it has before it is given up on. */
const FAST_TEST_TIMEOUT_MS = 30_000;
const SLOW_TEST_TIMEOUT_MS = 60_000;

export interface FleetDaemon {
  readonly home: DaemonHome;
  readonly root: TestRoot;
  readonly host: SeatdClient;
  readonly recording: Recording;
  /** The daemon's life; settles with its exit code. */
  readonly exited: Promise<number>;
  /** Another connection on the host token. */
  connect(): Promise<SeatdClient>;
  /** Raises SIGTERM, drives the manual clock until the daemon exits, and disposes the root. */
  stop(): Promise<number>;
}

export interface FleetBootOptions {
  /** These legacy safety scenarios opt into profiles; generic command tests use the default test root. */
  readonly execPolicy?: "any" | "profiles";
  readonly scriptFor: RecordingLauncherOptions["scriptFor"];
  readonly recording?: Recording;
  readonly storage?: "memory" | "sqlite-file";
  /** Whether conversations resume after a graceful stop, as `SEATD_RESUME_AFTER_DRAIN` sets it. Default: the product's. */
  readonly resumeAfterDrain?: "on" | "off";
  readonly transcriptHomeDir?: AbsolutePath;
  /** The pid the first sim seat gets. Default: `FIRST_SIM_PID`. */
  readonly firstPid?: number;
  /** How long a typed message has to show in its transcript. Default: the product's 180 s. */
  readonly pasteConfirmWindowMs?: number;
}

export interface FleetFolders {
  readonly workDir: string;
  readonly transcriptHome: AbsolutePath;
}

/** A home and the folders a seat works and writes its transcript in. */
export interface FleetScene extends FleetFolders {
  readonly home: DaemonHome;
}

/** The homes and daemons one test file boots, all taken down after each test. */
export interface FleetWorld {
  /** Pass it to `afterEach`. */
  runAll(): Promise<void>;
  /** A fresh home, removed after the test. */
  newHome(): Promise<DaemonHome>;
  /** A fresh home with a working folder and a harness-home folder. */
  newScene(): Promise<FleetScene>;
  /** A booted daemon over the home, stopped after the test. */
  boot(home: DaemonHome, options: FleetBootOptions): Promise<FleetDaemon>;
  /** Registers a cleanup for after the test. The last one registered runs first. */
  onCleanup(cleanup: () => Promise<void> | void): void;
}

export function createFleetWorld(): FleetWorld {
  const cleanups = createCleanups();
  const newHome = async (): Promise<DaemonHome> => {
    const home = await makeHome();
    cleanups.add(() => home.remove());
    return home;
  };
  return {
    runAll: () => cleanups.runAll(),
    onCleanup: (cleanup: () => Promise<void> | void): void => {
      cleanups.add(cleanup);
    },
    newHome,
    newScene: async (): Promise<FleetScene> => {
      const home = await newHome();
      return { home, ...(await newFolders(home)) };
    },
    boot: async (home: DaemonHome, options: FleetBootOptions): Promise<FleetDaemon> => {
      const daemon = await bootFleet(home, options);
      cleanups.add(async () => {
        await daemon.stop().catch(() => undefined);
      });
      return daemon;
    },
  };
}

export function userTurn(text: string): string {
  return `${JSON.stringify({ type: "user", message: { role: "user", content: text } })}\n`;
}

export function assistantTurn(text: string): string {
  return `${JSON.stringify({ type: "assistant", message: { role: "assistant", content: text } })}\n`;
}

/** Appends to a file by rewriting it whole: Bun has no append write. */
export async function appendTo(path: string, text: string): Promise<void> {
  const file = Bun.file(path);
  if (await file.exists()) {
    await Bun.write(path, (await file.text()) + text);
    return;
  }
  await Bun.write(path, text);
}

/**
 * Advances the manual clock to the given time in half-second slices, yielding to real I/O between
 * them, so every pump look on the way runs. For stretches longer than `awaitValue` drives.
 */
export async function advanceTo(daemon: FleetDaemon, targetMs: number): Promise<void> {
  while (daemon.root.clock.now() < targetMs) {
    daemon.root.clock.advance(Math.min(ADVANCE_SLICE_MS, targetMs - daemon.root.clock.now()));
    await Bun.sleep(1);
  }
}

/** Advances the manual clock a fixed number of slices, yielding to real I/O between them. */
export async function advanceSlices(daemon: FleetDaemon, slices: number): Promise<void> {
  for (let slice = 0; slice < slices; slice += 1) {
    daemon.root.clock.advance(CLOCK_SLICE_MS);
    await Bun.sleep(1);
  }
}

/** An actuated delivery's state a second before its confirm window ends, and once it has ended. */
export async function acrossConfirmWindow(
  daemon: FleetDaemon,
  actuated: DeliveryStatusResult,
): Promise<{ beforeEnd: DeliveryStatusResult; afterEnd: DeliveryStatusResult; windowEnd: number }> {
  // An actuated row's last update is the moment it was actuated, where its window starts.
  const windowEnd = actuated.updatedAt + PASTE_CONFIRM_WINDOW_MS;
  await advanceTo(daemon, windowEnd - BEFORE_WINDOW_END_MS);
  const beforeEnd = unwrap(await daemon.host.deliveryStatus(actuated.messageId));
  await advanceTo(daemon, windowEnd);
  const afterEnd = await awaitDelivery(daemon, actuated.messageId, { states: TERMINAL_STATES });
  return { beforeEnd, afterEnd, windowEnd };
}

export {
  ACTUATED_OR_TERMINAL,
  absolute,
  BUILDER_SESSION,
  DELIVERY_SCRIPT,
  FAST_TEST_TIMEOUT_MS,
  FIRST_SIM_PID,
  NEIGHBOUR_SESSION,
  SLOW_TEST_TIMEOUT_MS,
  SUBMIT_CLEAR_KEYS,
  TERMINAL_STATES,
  UUID_SHAPE,
  WAKE_TURN,
};
