import type { SessionInspection } from "@seatd/protocol/verb-session-identity";
import { createSystemClock } from "#adapters/system-clock/system-clock.adapter.ts";
import { createTerminalHolderAdapter } from "#adapters/terminal-holder/terminal-holder.adapter.ts";
import { codexRoot, writeRollout } from "#adapters/transcripts/_transcript-rollouts.ts";
import { holderLaunch } from "#composition/own-build.ts";
import type { TerminalHolder } from "#features/seats/terminal-holder.port.ts";
import { createMemoryLogger } from "#kernel/logger.memory.ts";
import { awaitValue } from "./_awaits.ts";
import { type BootedDaemon, bootDaemon, type DaemonHome, makeHome, unwrap } from "./_harness.ts";
import { argumentsOf } from "./_process-reads.ts";
import { startRealHolder } from "./_real-holder.ts";

const SCRIPT = `#!/bin/sh
stty raw -echo
exec '${process.execPath}' '${import.meta.dir}/../src/adapters/transcripts/_session-identity-program.ts' "$@"
`;
const SESSION_SEAT = "session-owner";

interface SessionIdentityRig extends AsyncDisposable {
  readonly daemon: BootedDaemon;
  readonly home: DaemonHome;
  readonly firstPath: string;
  readonly secondPath: string;
  restart(): Promise<void>;
}

async function prepareSessionProgram(
  home: DaemonHome,
): Promise<{ readonly firstPath: string; readonly secondPath: string }> {
  const paths = { firstPath: "", secondPath: "" };
  paths.firstPath = writeRollout({
    root: codexRoot(home.dir),
    sessionId: "first-session",
    cwd: home.dir,
    startedAtMs: Date.now(),
  });
  paths.secondPath = writeRollout({
    root: codexRoot(home.dir),
    sessionId: "chosen-session",
    cwd: home.dir,
    startedAtMs: Date.now(),
  });
  await Bun.write(`${home.providerBinDir}/codex`, SCRIPT);
  await Bun.spawn(["chmod", "755", `${home.providerBinDir}/codex`]).exited;
  return paths;
}

async function sessionIdentityRig(): Promise<SessionIdentityRig> {
  const home = await makeHome();
  const holder = await startRealHolder(home.rootDir);
  const holderFactory = (): TerminalHolder =>
    createTerminalHolderAdapter({
      rootDir: home.rootDir,
      isManaged: false,
      holderMissing: "seatd-holder.service is not running",
      launch: holderLaunch(home.rootDir, []),
      clock: createSystemClock(),
      logger: createMemoryLogger(),
    });
  const paths = await prepareSessionProgram(home);
  const boot = (): Promise<BootedDaemon> =>
    bootDaemon(home, {
      storage: "sqlite-file",
      holder: holderFactory,
      transcriptHomeDir: home.rootDir,
      roles: ["operator"],
      harnessProfiles: JSON.stringify([
        {
          provider: "codex",
          inputBox: { rule: "-", prompt: ">" },
          transcripts: { format: "dayFolders", roots: [codexRoot(home.dir)] },
        },
      ]),
    });
  let daemon = await boot();
  return {
    home,
    ...paths,
    get daemon(): BootedDaemon {
      return daemon;
    },
    restart: async (): Promise<void> => {
      await daemon.stop();
      daemon = await boot();
    },
    [Symbol.asyncDispose]: async (): Promise<void> => {
      try {
        await daemon.stop();
      } finally {
        await holder.stop();
        await home.remove();
      }
    },
  };
}

function resumeArgs(
  rig: SessionIdentityRig,
  expected: { readonly pid: number; readonly sessionId: string },
): Promise<readonly string[]> {
  return awaitValue(
    rig.daemon,
    async () => {
      const args = await argumentsOf(expected.pid);
      if (args.includes(expected.sessionId)) {
        return args;
      }
    },
    { what: "the resumed process's persisted session argument" },
  );
}

/**
 * The writer's selection once its process is ready, as its screen says: a restarted writer holds both files before it
 * reads its input, and its descriptor table moves until it does.
 */
function inspectWriter(rig: SessionIdentityRig): Promise<SessionInspection> {
  return awaitValue(
    rig.daemon,
    async () => {
      const screen = unwrap(await rig.daemon.host.readScreen(SESSION_SEAT));
      if ("frame" in screen && screen.frame.includes("writer-ready")) {
        const current = unwrap(await rig.daemon.host.sessionInspect(SESSION_SEAT));
        if (current.selection !== null && current.candidates.length === 2) {
          return current;
        }
      }
    },
    { what: "the restarted writer's complete session selection" },
  );
}

async function declareWriterSession(
  rig: SessionIdentityRig,
  options: { readonly sessionId: string; readonly model: string },
): Promise<void> {
  unwrap(
    await rig.daemon.host.declare({
      seat: SESSION_SEAT,
      provider: "codex",
      workDir: rig.home.dir,
      model: options.model,
      harnessSessionId: options.sessionId,
      extraArgs: ["--future-arity", "resume", "--future-switch=value"],
      env: Object.fromEntries([
        ["FIRST_TRANSCRIPT", rig.firstPath],
        ["SECOND_TRANSCRIPT", rig.secondPath],
      ]),
    }),
  );
}

export type { SessionIdentityRig };
export { declareWriterSession, inspectWriter, resumeArgs, SESSION_SEAT, sessionIdentityRig };
