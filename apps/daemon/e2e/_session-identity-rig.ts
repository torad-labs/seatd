import type { DeclareRequest } from "@seatd/client/seatd-client";
import type { StartResult } from "@seatd/protocol/verb-results-lifecycle";
import type { SessionInspection } from "@seatd/protocol/verb-session-identity";
import { codexRoot, writeRollout } from "#adapters/transcripts/_transcript-rollouts.ts";
import { awaitValue } from "./_awaits.ts";
import { type BootedDaemon, bootDaemon, type DaemonHome, drive, makeHome, unwrap } from "./_harness.ts";
import { argumentsOf } from "./_process-reads.ts";
import { holderReachedOn, startRealHolder } from "./_real-holder.ts";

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
  const rollout = (sessionId: string): string =>
    writeRollout({ root: codexRoot(home.dir), sessionId, cwd: home.dir, startedAtMs: Date.now() });
  const paths = { firstPath: rollout("first-session"), secondPath: rollout("chosen-session") };
  await Bun.write(`${home.providerBinDir}/codex`, SCRIPT);
  await Bun.spawn(["chmod", "755", `${home.providerBinDir}/codex`]).exited;
  return paths;
}

async function sessionIdentityRig(): Promise<SessionIdentityRig> {
  const home = await makeHome();
  const holder = await startRealHolder(home.rootDir);
  const paths = await prepareSessionProgram(home);
  const boot = (): Promise<BootedDaemon> =>
    bootDaemon(home, {
      storage: "sqlite-file",
      holder: holderReachedOn(home.rootDir),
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

/** The writer's declaration, which gives it both of its session files. */
function writerDeclaration(rig: SessionIdentityRig): DeclareRequest {
  return {
    seat: SESSION_SEAT,
    provider: "codex",
    workDir: rig.home.dir,
    extraArgs: ["--future-arity", "resume", "--future-switch=value"],
    env: Object.fromEntries([
      ["FIRST_TRANSCRIPT", rig.firstPath],
      ["SECOND_TRANSCRIPT", rig.secondPath],
    ]),
  };
}

/** Declares and starts the writer, and answers its start once it holds both of its session files open. */
async function startWriter(rig: SessionIdentityRig): Promise<StartResult> {
  const { daemon } = rig;
  unwrap(await daemon.host.declare(writerDeclaration(rig)));
  const started = unwrap(await drive(daemon.root, daemon.host.start({ seat: SESSION_SEAT })));
  await inspectWriter(rig);
  return started;
}

async function declareWriterSession(
  rig: SessionIdentityRig,
  options: { readonly sessionId: string; readonly model: string },
): Promise<void> {
  unwrap(
    await rig.daemon.host.declare({
      ...writerDeclaration(rig),
      model: options.model,
      harnessSessionId: options.sessionId,
    }),
  );
}

export type { SessionIdentityRig };
export { declareWriterSession, inspectWriter, resumeArgs, SESSION_SEAT, sessionIdentityRig, startWriter };
