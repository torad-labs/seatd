import { createSeatdClient, type SeatdClient } from "@seatd/client/seatd-client";
import type { SimScript } from "#adapters/sim-backend/sim-backend.adapter.ts";
import type { DaemonExitCode } from "#features/daemon/daemon.service.ts";
import type { ProcessSpec } from "#features/seats/seat-launcher.port.ts";
import { createSeatScopesMemory } from "#features/seats/seat-scopes.memory.ts";
import type {
  ScopeLaunch,
  ScopeLimits,
  ScopeStopOutcome,
  SeatScopes,
  SurvivorScan,
} from "#features/seats/seat-scopes.port.ts";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import {
  createRecording,
  type DaemonHome,
  drive,
  makeHome,
  type Recording,
  recordingLauncher,
  unwrap,
} from "../../e2e/_harness.ts";
import { createTestRoot, type TestRoot } from "./test-root.ts";

/*
 * A booted daemon for the codex session tests: the daemon root as the daemon runs it, with `codex`
 * trusted, over a harness home the tests write rollouts into. Only the PTY (sim seats that play a
 * script), systemd (memory scopes) and the clock are fakes.
 */

/** The pid the first sim seat gets, clear of the test root's own sim backend. */
const FIRST_SIM_PID = 920_000;

/** How many tries a boot gets to be answered, and how far each try moves the manual clock. */
const MAX_BOOT_ATTEMPTS = 2000;
const BOOT_TICK_MS = 5;

type DaemonRun = ReturnType<TestRoot["run"]>;

type ScriptChooser = (spec: ProcessSpec, folders: Folders) => SimScript;

/** A survivor scan the test holds, as a slow `systemctl` holds it. */
interface ScanHold {
  /** Settles once a scan is asked for. */
  readonly asked: Promise<void>;
  /** Lets the held scans answer. */
  release(): void;
}

/** systemd's scopes in memory, with a survivor scan the test can hold as a slow `systemctl` holds it. */
interface HeldScopes {
  readonly scopes: SeatScopes;
  /** Holds the next scans, until the hold is released. */
  hold(): ScanHold;
}

/** The folders a codex seat may work in, and the home its harness keeps its rollouts under. */
interface Folders {
  readonly harnessHome: AbsolutePath;
  readonly declared: string;
  readonly elsewhere: string;
}

/** The host's connection to a booted daemon, and the token it was made with. */
interface HostConnection {
  readonly host: SeatdClient;
  readonly hostToken: string;
}

/** A daemon whose root is running, before the host is connected to it. */
interface StartedRoot {
  readonly root: TestRoot;
  readonly exited: DaemonRun;
  readonly recording: Recording;
  readonly folders: Folders;
  readonly held: HeldScopes;
}

function absolute(raw: string): AbsolutePath {
  const parsed = parseAbsolutePath(raw);
  if (!parsed.ok) {
    throw new Error(`test path refused: ${raw}`);
  }
  return parsed.value;
}

function createHeldScopes(): HeldScopes {
  const inner = createSeatScopesMemory({ isCapping: false });
  // The scan the daemon makes at boot answers unknown, as a sick user bus does, so the first start
  // scans again before it spawns, and that scan is one a test can hold.
  inner.failNextScans(1);
  let held: Promise<void> = Promise.resolve();
  let onAsked: (() => void) | undefined;
  return {
    scopes: {
      capabilities: inner.capabilities,
      variables: inner.variables,
      reclaimCommandOf: (scopes: readonly ScopeName[]): string => inner.reclaimCommandOf(scopes),
      prepare: (seat: SeatName, limits: ScopeLimits): ScopeLaunch | undefined => inner.prepare(seat, limits),
      stop: (scope: ScopeName): Promise<ScopeStopOutcome> => inner.stop(scope),
      listSurvivors: async (timeoutMs: number): Promise<SurvivorScan> => {
        onAsked?.();
        await held;
        return inner.listSurvivors(timeoutMs);
      },
    },
    hold: (): ScanHold => {
      const gate = Promise.withResolvers<void>();
      const asked = Promise.withResolvers<void>();
      held = gate.promise;
      onAsked = (): void => asked.resolve();
      return {
        asked: asked.promise,
        release: (): void => {
          onAsked = undefined;
          gate.resolve();
        },
      };
    },
  };
}

/** A sim seat that answers the wake, and then exits with `exitCode` or, with none, stays up until killed. */
function answeringWake(exitCode: number | undefined): SimScript {
  const output = new TextEncoder().encode("ok\r\n");
  return { turns: [{ output, exitCode }] };
}

/** The token the daemon has published, or none before it has. */
async function publishedToken(path: string): Promise<string> {
  const file = Bun.file(path);
  if (!(await file.exists())) {
    return "";
  }
  return (await file.text()).trim();
}

/** Connects the host once the daemon's token answers a handshake; throws if the run ends first or never answers. */
async function connectHost(root: TestRoot, exited: DaemonRun): Promise<HostConnection> {
  let bootExit: DaemonExitCode | undefined;
  let bootError: unknown;
  void exited.then(
    (code: DaemonExitCode): void => {
      bootExit = code;
    },
    (error: unknown): void => {
      bootError = error;
    },
  );
  for (let attempt = 0; attempt < MAX_BOOT_ATTEMPTS; attempt += 1) {
    root.clock.advance(BOOT_TICK_MS);
    if (bootError !== undefined) {
      throw bootError;
    }
    if (bootExit !== undefined) {
      throw new Error(`the daemon exited during boot with code ${bootExit}`);
    }
    const token = await publishedToken(root.config.hostTokenPath);
    if (token.length > 0) {
      const connected = await createSeatdClient({ socketPath: root.config.socketPath, token });
      if (connected.ok) {
        return { host: connected.value, hostToken: token };
      }
    }
    await Bun.sleep(1);
  }
  throw new Error("the daemon never answered a host handshake");
}

/** Ends the root's run and disposes it, the disposal even when the run does not end under the drive. */
async function stopRoot(root: TestRoot, exited: DaemonRun): Promise<void> {
  root.signals.raise("SIGTERM");
  try {
    await drive(root, exited);
  } finally {
    await root[Symbol.asyncDispose]();
  }
}

/** Starts the root over a home, writing `codex` where provider trust wants it and making the folders. */
async function startRoot(home: DaemonHome, scriptFor: ScriptChooser): Promise<StartedRoot> {
  // The sim never runs the file, but executable PATH lookup uses the same permission as production.
  await Bun.write(`${home.providerBinDir}/codex`, "");
  await Bun.spawn(["chmod", "755", `${home.providerBinDir}/codex`]).exited;
  const folders: Folders = {
    harnessHome: absolute(`${home.dir}/harness-home`),
    declared: `${home.dir}/declared`,
    elsewhere: `${home.dir}/elsewhere`,
  };
  await Bun.spawn(["mkdir", "-p", folders.harnessHome, folders.declared, folders.elsewhere]).exited;
  const recording = createRecording();
  const held = createHeldScopes();
  const root = await createTestRoot({
    rootDir: home.rootDir,
    providerBinDir: home.providerBinDir,
    launcher: recordingLauncher(recording, {
      scriptFor: (spec: ProcessSpec): SimScript => scriptFor(spec, folders),
      firstPid: FIRST_SIM_PID,
    }),
    scopes: held.scopes,
    transcriptHomeDir: folders.harnessHome,
    harnessProfiles: JSON.stringify([
      {
        provider: "codex",
        wakeText: "seat lifecycle wake — reply ok",
        // Simulated PTYs have no kernel environment; these scenarios use fixed fixture roots.
        transcripts: {
          format: "dayFolders",
          roots: [
            `${folders.harnessHome}/.codex/sessions`,
            `${folders.harnessHome}/.openclaw/agents/*/agent/codex-home/sessions`,
          ],
        },
      },
    ]),
  });
  return { root, exited: root.run(), recording, folders, held };
}

/** A boot that failed and then failed to stop: both errors, with the boot's as the cause. */
function bootAndStopFailure(bootError: unknown, stopError: unknown): AggregateError {
  return new AggregateError([bootError, stopError], "the daemon failed to boot, and then to stop", {
    cause: bootError,
  });
}

/**
 * Connects the host to a started root. Until the daemon is handed back, a failed boot stops and
 * disposes the root here: disposing it closes the listener and the lease, which ending its run alone
 * leaves open.
 */
async function connectOrStop(started: StartedRoot): Promise<HostConnection> {
  const { root, exited } = started;
  try {
    return await connectHost(root, exited);
  } catch (bootError) {
    const stopError = await stopRoot(root, exited).then(
      (): undefined => undefined,
      (failure: unknown): unknown => failure,
    );
    if (stopError === undefined) {
      throw bootError;
    }
    throw bootAndStopFailure(bootError, stopError);
  }
}

/** A booted daemon, which each test disposes itself: integration tests run concurrently. */
export interface CodexDaemon extends AsyncDisposable {
  readonly root: TestRoot;
  readonly host: SeatdClient;
  readonly recording: Recording;
  readonly folders: Folders;
  readonly held: HeldScopes;
  /** Another connection on the host token. */
  connect(): Promise<SeatdClient>;
}

/** What a boot may choose: each seat process's script, by where it was started. By default every one stays up. */
export interface CodexBootOptions {
  readonly scriptFor?: ScriptChooser;
}

/** A script that stays up until the seat is killed. */
export function stays(): SimScript {
  return answeringWake(undefined);
}

/** A script that exits as soon as it has answered the wake, having begun no rollout. */
export function exitsAfterWake(): SimScript {
  return answeringWake(0);
}

/**
 * Boots the daemon with `codex` trusted, over a harness home the test writes rollouts into, and
 * connects the host once its token answers a handshake.
 */
export async function bootCodexDaemon(options: CodexBootOptions = {}): Promise<CodexDaemon> {
  const home = await makeHome();
  try {
    const started = await startRoot(home, options.scriptFor ?? stays);
    const { host, hostToken } = await connectOrStop(started);
    const clients: SeatdClient[] = [host];
    return {
      root: started.root,
      host,
      recording: started.recording,
      folders: started.folders,
      held: started.held,
      connect: async (): Promise<SeatdClient> => {
        const client = unwrap(
          await createSeatdClient({ socketPath: started.root.config.socketPath, token: hostToken }),
        );
        clients.push(client);
        return client;
      },
      [Symbol.asyncDispose]: async (): Promise<void> => {
        for (const client of clients) {
          client.close();
        }
        await stopRoot(started.root, started.exited);
        await home.remove();
      },
    };
  } catch (bootError) {
    await home.remove();
    throw bootError;
  }
}
