import type { AgyState } from "../adapters/agy-state/agy-state.adapter.ts";
import type {
  AcpSessionDeps,
  ClaudeLaunchArgs,
  JsonRecord,
  SessionRecordStore,
  TurnUsage,
} from "./acp.types.ts";
import { createTranslatorAgyState } from "./acp-agy-state.adapter.ts";
import { parseClaudeArgs } from "./acp-args.policy.ts";
import { type AcpBridgeConfig, parseAcpBridgeConfig } from "./acp-bridge-config.policy.ts";
import { stopCommandUnder } from "./acp-command-stop.adapter.ts";
import {
  createContextBaselineStore,
  readAgyCatalog,
  readAgyRuleFiles,
  readAgyTranscriptHead,
  readAgyTranscriptUsage,
} from "./acp-context.adapter.ts";
import type { AgyCatalogServer, AgyTranscriptHead, MemoryFileText } from "./acp-context.types.ts";
import { describeError } from "./acp-error.policy.ts";
import {
  claudeSessionRecordPathOf,
  createSessionMapStore,
  linesOfBytes,
  translatorFilesOf,
} from "./acp-files.adapter.ts";
import { fetchGatewayModelIds } from "./acp-gateway-models.adapter.ts";
import { hookEdgesOf } from "./acp-hook-edges.adapter.ts";
import { startSdkMcpBridge } from "./acp-mcp-bridge.adapter.ts";
import { readMcpShare } from "./acp-mcp-share.adapter.ts";
import { readClaudeMemory } from "./acp-memory.adapter.ts";
import { readOwnMcpServers } from "./acp-own-mcp.adapter.ts";
import type { PeerEnv, PeerInbox, PeerInboxOptions } from "./acp-peer.types.ts";
import { openAcpPeerInbox } from "./acp-peer-inbox.service.ts";
import { canNamePeerSocket } from "./acp-peer-record.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";
import type { CommandStop } from "./acp-session-deps.types.ts";
import { createSessionRecordStore } from "./acp-session-record.adapter.ts";
import { createSkillCatalog } from "./acp-skills.adapter.ts";
import { createSubagentWatchPort } from "./acp-subagent-watch.adapter.ts";
import { resolveFallbackClaudeVersion } from "./acp-version.adapter.ts";
import { createWakeupWatchPort } from "./acp-wakeup-watch.adapter.ts";

/*
 * Bun-native process adapter for `seatd-pipe --acp`: wires a configurable ACP subprocess (`agy acp` by default, or
 * any `--acp-bin` agent) to `runAcpSession` from `process.stdin` to `process.stdout`.
 */

/** What only the default `agy` has: its transcripts, MCP catalog and rule files, the gateway's models, steering. */
function agyEdgesOf(options: {
  readonly cwd: string;
  readonly agy: AgyState;
  readonly configDir: string | undefined;
}): Partial<AcpSessionDeps> {
  const { cwd, agy, configDir } = options;
  return {
    readAgyUsage: (agySessionId: string): Promise<TurnUsage | undefined> =>
      readAgyTranscriptUsage(agy, agySessionId),
    readAgyTranscriptHead: (agySessionId: string): Promise<AgyTranscriptHead | undefined> =>
      readAgyTranscriptHead(agy, agySessionId),
    readAgyCatalog: (
      names: readonly string[],
      reading?: { readonly isDescribed: boolean },
    ): Promise<readonly AgyCatalogServer[]> => readAgyCatalog(agy, names, reading),
    readAgyRuleFiles: (): Promise<readonly MemoryFileText[]> => readAgyRuleFiles(agy, cwd),
    readClaudeMemory: (): Promise<readonly MemoryFileText[]> =>
      readClaudeMemory({ cwd, configDir, home: Bun.env.HOME, agy }),
    listGatewayModels: (): Promise<readonly string[]> => fetchGatewayModelIds(Bun.env),
    subagentWatch: createSubagentWatchPort(agy),
    wakeupWatch: createWakeupWatchPort(agy),
    canSteerTurns: true,
  };
}

/**
 * How a file of the person's own Claude setup the bridge reads (settings, skills, the MCP share) resolves: its real
 * path, or none for anything in `agy`'s tree, whatever path or link leads there, in either `--agy-reads` mode, since
 * none of them is on the fixed list of `agy` files the bridge may read (`agy-state.adapter.ts`).
 */
function ownFilesOf(agy: AgyState): (path: string) => Promise<string | undefined> {
  return (path: string): Promise<string | undefined> => agy.resolveOutside(path);
}

interface AcpProcessOptions {
  readonly bridge: AcpBridgeConfig;
  readonly launch: ClaudeLaunchArgs;
  readonly cwd: string;
  readonly agy: AgyState;
}

function ownMcpServersOfBridge(
  agy: AgyState,
  options: Pick<AcpProcessOptions, "bridge" | "cwd">,
): Promise<AcpSessionDeps["ownMcpServers"]> {
  const { bridge, cwd } = options;
  const override = bridge.ownMcpConfigPath;
  if (override === undefined && !bridge.isDefaultAgy) {
    return Promise.resolve(undefined);
  }
  let path = override;
  if (override !== undefined && !override.startsWith("/")) {
    path = `${cwd}/${override}`;
  }
  return readOwnMcpServers(agy, path);
}

/** The person's own Claude setup the bridge reads once at start: skills, the MCP share and settings hooks. */
async function ownSetupOf(
  options: AcpProcessOptions,
  files: { readonly configDir: string | undefined; transcriptPathOf(sessionId: string): string | undefined },
): Promise<Pick<AcpSessionDeps, "discoverSkills" | "mcpShare" | "hooks" | "startAgy">> {
  const { bridge, cwd, agy } = options;
  const { configDir, transcriptPathOf } = files;
  const resolve = ownFilesOf(agy);
  const skillCatalog = createSkillCatalog({
    cwd,
    configDir,
    homeDir: Bun.env.HOME,
    pluginDir: Bun.env.CLAUDE_CODE_DESKTOP_SKILLS_PLUGIN_DIR,
    log,
    realPathOf: resolve,
  });
  return {
    discoverSkills: () => skillCatalog.load(),
    mcpShare: await readMcpShare({
      path: bridge.mcpSharePath,
      isDefaultAgy: bridge.isDefaultAgy,
      log,
      resolve,
    }),
    ...(await hookEdgesOf({ bridge, cwd, env: Bun.env, configDir, transcriptPathOf, log, resolve })),
  };
}

function log(line: string): void {
  process.stderr.write(`${line}\n`);
}

async function createAcpProcessDeps(options: AcpProcessOptions): Promise<AcpSessionDeps> {
  const { bridge, launch, cwd, agy } = options;
  const files = translatorFilesOf(cwd, { env: Bun.env, agyState: agy });
  const { configDir, sessionsDir, openTranscript } = files;
  let agySpecific: Partial<AcpSessionDeps> = {};
  if (bridge.isDefaultAgy) {
    agySpecific = agyEdgesOf({ cwd, agy, configDir });
  }
  return {
    cwd,
    prefix: bridge.prefix,
    launch,
    pid: process.pid,
    now: () => Date.now(),
    uuid: () => crypto.randomUUID(),
    writeLine: (line: JsonRecord): void => {
      process.stdout.write(`${JSON.stringify(line)}\n`);
    },
    log,
    ...(await ownSetupOf(options, files)),
    startSdkBridge: startSdkMcpBridge,
    openTranscript,
    openSessionRecord: (): SessionRecordStore =>
      createSessionRecordStore({
        path: claudeSessionRecordPathOf(sessionsDir, process.pid),
        cwd,
        version: launch.version,
        hostSessionId: Bun.env.CLAUDE_CODE_HOST_SESSION_ID,
        canNamePeerSocket: canNamePeerSocket({ mode: bridge.peerSocket, seat: Bun.env.SEATD_SEAT }),
        sessionName: Bun.env.CLAUDE_CODE_SESSION_NAME,
      }),
    peerEnv: Bun.env,
    openPeerInbox: (env: PeerEnv, inbox: PeerInboxOptions): Promise<PeerInbox | undefined> =>
      openAcpPeerInbox(env, { ...inbox, sessionsDir, pid: process.pid }),
    sessionMap: createSessionMapStore(sessionsDir, { log }),
    compactAt: bridge.compactAt,
    ownMcpServers: await ownMcpServersOfBridge(agy, { bridge, cwd }),
    readOwnMcpServers: () => ownMcpServersOfBridge(agy, { bridge, cwd }),
    contextBaselines: createContextBaselineStore(sessionsDir),
    stopCommand: (command: string): Promise<CommandStop> => stopCommandUnder(process.pid, command),
    ...agySpecific,
  };
}

const SHUTDOWN_SIGNALS = ["SIGTERM", "SIGHUP", "SIGINT"] as const;

/** A shell reports a process a signal ended as 128 plus the signal's number. */
const SIGNAL_EXIT_BASE = 128;
const HANGUP = 1;
const INTERRUPT = 2;
const TERMINATE = 15;
const SIGNAL_EXIT_STATUS: ReadonlyMap<string, number> = new Map([
  ["SIGHUP", SIGNAL_EXIT_BASE + HANGUP],
  ["SIGINT", SIGNAL_EXIT_BASE + INTERRUPT],
  ["SIGTERM", SIGNAL_EXIT_BASE + TERMINATE],
]);

/**
 * What a forced end must withdraw at once, registered as each part comes to exist during startup and the session:
 * the record, the peer socket and key, the hooks' groups and env files. A part not made yet is simply not there.
 */
function createForcedCleanup(): AcpShutdownSignals["cleanup"] {
  const steps: (() => void)[] = [];
  return {
    add: (withdraw: () => void): void => {
      steps.push(withdraw);
    },
    runSync: (): void => {
      for (const withdraw of steps.splice(0)) {
        try {
          withdraw();
        } catch (error: unknown) {
          // One part that cannot be withdrawn never keeps the others.
          process.stderr.write(`seatd-pipe: forced cleanup step failed: ${describeError(error)}\n`);
        }
      }
    },
  };
}

/** How termination signals end the session, and the status the process then exits with. */
interface AcpShutdownSignals {
  readonly requested: Promise<void>;
  readonly cleanup: { add(withdraw: () => void): void; runSync(): void };
  exitStatus(): number;
  dispose(): void;
}

/**
 * Installed before any startup step can wait, so a signal is answered however far the bridge got. The first
 * termination signal asks for shutdown. A second one, or the bound on shutdown a launcher's kill sets (`boundMs` from
 * the first signal), ends the process at once: what `cleanup` holds is withdrawn synchronously (the record, socket and
 * key, every hook group and env file) and the process exits with the signal's status, whatever it was waiting on, a
 * stalled read of a startup file or a transcript write included.
 */
function acpShutdownSignals(boundMs: number | undefined): AcpShutdownSignals {
  const shutdown = Promise.withResolvers<void>();
  const cleanup = createForcedCleanup();
  let isRequested = false;
  let status = 0;
  const endAtOnce = (): void => {
    cleanup.runSync();
    process.exit(status);
  };
  const onSignal = (signal: string): void => {
    status = SIGNAL_EXIT_STATUS.get(signal) ?? 1;
    if (isRequested) {
      endAtOnce();
      return;
    }
    isRequested = true;
    shutdown.resolve();
    if (boundMs !== undefined) {
      // Unref'd, so a shutdown that ends sooner is never held for it.
      setTimeout(endAtOnce, boundMs).unref();
    }
  };
  for (const signal of SHUTDOWN_SIGNALS) {
    process.on(signal, onSignal);
  }
  return {
    requested: shutdown.promise,
    cleanup,
    // A shutdown that ran its course exits cleanly; only a forced end exits with the signal's status.
    exitStatus: (): number => 0,
    dispose: (): void => {
      for (const signal of SHUTDOWN_SIGNALS) {
        process.off(signal, onSignal);
      }
    },
  };
}

/** How long the launcher waits after SIGTERM before it kills an outgoing translator (`pipe-child-stop.service.ts`). */
const LAUNCHER_KILL_MS = 5000;
/** What shutdown leaves before the launcher's kill, for the synchronous end and the process's own exit. */
const LAUNCHER_KILL_MARGIN_MS = 1000;

/**
 * The bound on shutdown from the first signal, for a translator a launcher started: under the launcher's kill, so no
 * hook outlives a SIGKILL nothing can answer. A translator Desktop runs itself has none, and gives SessionEnd Claude
 * Code's own bound.
 */
function shutdownBoundOf(bridge: AcpBridgeConfig): number | undefined {
  if (!bridge.isLaunched) {
    return undefined;
  }
  return LAUNCHER_KILL_MS - LAUNCHER_KILL_MARGIN_MS;
}

async function runAcpProcess(bridge: AcpBridgeConfig, signals: AcpShutdownSignals): Promise<void> {
  const launch = parseClaudeArgs(bridge.restArgv, {
    fallbackVersion: await resolveFallbackClaudeVersion(bridge.restArgv, Bun.env),
  });
  const cwd = process.cwd();
  const agy = createTranslatorAgyState(Bun.env.HOME, bridge.agyReads);
  const deps = await createAcpProcessDeps({ bridge, launch, cwd, agy });
  await runAcpSession(deps, linesOfBytes(process.stdin), {
    shutdown: signals.requested,
    onPart: signals.cleanup.add,
  });
}

/** Runs `seatd-pipe --acp` for a Claude Desktop stream-json session. */
async function runAcp(argv: readonly string[]): Promise<number> {
  const bridge = parseAcpBridgeConfig(argv, Bun.env.HOME);
  const signals = acpShutdownSignals(shutdownBoundOf(bridge));
  try {
    await runAcpProcess(bridge, signals);
    return signals.exitStatus();
  } finally {
    // Whatever a step still waiting at the end made (a SessionStart hook's env file among them) goes with the process.
    signals.cleanup.runSync();
    signals.dispose();
  }
}

export { runAcp };
