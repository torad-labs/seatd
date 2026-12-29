import { createSeatdClient, type SeatdClient } from "@seatd/client/seatd-client";
import type { SimScript } from "#adapters/sim-backend/sim-backend.adapter.ts";
import type { ProcessSpec } from "#features/seats/seat-launcher.port.ts";
import { createSeatScopesMemory, type SeatScopesMemory } from "#features/seats/seat-scopes.memory.ts";
import { absolute } from "#kernel/_seat-names.ts";
import type { AbsolutePath } from "#kernel/absolute-path.ts";
import { type DaemonHome, drive, makeHome, recordingLauncher, unwrap } from "../../e2e/_harness.ts";
import { connectHostWhenReady, type HostLink, watchExit } from "../../e2e/_host-ready.ts";
import { createRecording, type Recording } from "../../e2e/_recorded-process.ts";
import { createTestRoot, type TestRoot } from "./test-root.ts";

/*
 * A booted daemon for the codex session tests: the daemon root as the daemon runs it, with `codex`
 * trusted, over a harness home the tests write rollouts into. Only the PTY (sim seats that play a
 * script), systemd (memory scopes) and the clock are fakes.
 */

/** The pid the first sim seat gets, clear of the test root's own sim backend. */
const FIRST_SIM_PID = 920_000_000;

type DaemonRun = ReturnType<TestRoot["run"]>;

type ScriptChooser = (spec: ProcessSpec, folders: Folders) => SimScript;

/** The folders a codex seat may work in, and the home its harness keeps its rollouts under. */
interface Folders {
  readonly harnessHome: AbsolutePath;
  readonly declared: string;
  readonly elsewhere: string;
}

/** A daemon whose root is running, before the host is connected to it. */
interface StartedRoot {
  readonly root: TestRoot;
  readonly exited: DaemonRun;
  readonly recording: Recording;
  readonly folders: Folders;
  readonly scopes: SeatScopesMemory;
}

/** A sim seat that answers the wake, and then exits with `exitCode` or, with none, stays up until killed. */
function answeringWake(exitCode: number | undefined): SimScript {
  const output = new TextEncoder().encode("ok\r\n");
  return { turns: [{ output, exitCode }] };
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
  const scopes = createSeatScopesMemory({ isCapping: false });
  // The scan the daemon makes at boot answers unknown, as a sick user bus does, so the first start
  // scans again before it spawns, and that scan is one a test can hold.
  scopes.failNextScans(1);
  const root = await createTestRoot({
    rootDir: home.rootDir,
    providerBinDir: home.providerBinDir,
    launcher: recordingLauncher(recording, {
      scriptFor: (spec: ProcessSpec): SimScript => scriptFor(spec, folders),
      firstPid: FIRST_SIM_PID,
    }),
    scopes,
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
  return { root, exited: root.run(), recording, folders, scopes };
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
async function connectOrStop(started: StartedRoot): Promise<HostLink> {
  const { root, exited } = started;
  try {
    return await connectHostWhenReady(root, watchExit(exited));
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
  readonly scopes: SeatScopesMemory;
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
    const { host, token } = await connectOrStop(started);
    const clients: SeatdClient[] = [host];
    return {
      root: started.root,
      host,
      recording: started.recording,
      folders: started.folders,
      scopes: started.scopes,
      connect: async (): Promise<SeatdClient> => {
        const client = unwrap(await createSeatdClient({ socketPath: started.root.config.socketPath, token }));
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
