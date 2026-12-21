import {
  type AgyUnpinOutcome,
  unpinAgyConversation,
} from "../adapters/agy-state/agy-pinned-servers.sqlite.ts";
import type { AgyState } from "../adapters/agy-state/agy-state.adapter.ts";
import {
  type FirstOriginal,
  keepFirstOriginalSync,
} from "../adapters/host-files/first-original-file.adapter.ts";
import { resolveMcpLaunchInputs } from "../adapters/host-files/mcp-launch-files.adapter.ts";
import { realPlaceOf } from "../adapters/host-files/real-place.adapter.ts";
import type {
  AcpSessionDeps,
  ClaudeLaunchArgs,
  JsonRecord,
  SessionRecordStore,
  TurnUsage,
} from "./acp.types.ts";
import { processAgyChildren } from "./acp-agy-children.adapter.ts";
import { type AgyRegistration, createAgyRegistration } from "./acp-agy-registration.adapter.ts";
import { createTranslatorAgyState } from "./acp-agy-state.adapter.ts";
import { parseClaudeArgs } from "./acp-args.policy.ts";
import { type AcpBridgeConfig, parseAcpBridgeConfig } from "./acp-bridge-config.policy.ts";
import type { ConnectionWitnesses } from "./acp-connection-witnesses.adapter.ts";
import {
  createContextBaselineStore,
  readAgyCatalog,
  readAgyRuleFiles,
  readAgyTranscriptHead,
  readAgyTranscriptUsage,
} from "./acp-context.adapter.ts";
import type { AgyCatalogServer, AgyTranscriptHead, MemoryFileText } from "./acp-context.types.ts";
import {
  claudeSessionRecordPathOf,
  createSessionMapStore,
  linesOfBytes,
  translatorFilesOf,
} from "./acp-files.adapter.ts";
import { readGatewayModels } from "./acp-gateway-models.adapter.ts";
import type { GatewayModels } from "./acp-gateway-models.policy.ts";
import { hookEdgesOf } from "./acp-hook-edges.adapter.ts";
import { startSdkMcpBridge } from "./acp-mcp-bridge.adapter.ts";
import { readMcpShare } from "./acp-mcp-share.adapter.ts";
import { readClaudeMemory } from "./acp-memory.adapter.ts";
import { desktopModelIdsOf } from "./acp-model-ids.policy.ts";
import { readOwnMcpServers } from "./acp-own-mcp.adapter.ts";
import { ownedScheduleClock } from "./acp-owned-schedules.service.ts";
import { edgesBehind, type LauncherWatch, launcherWatchOf } from "./acp-parent-watch.adapter.ts";
import type { PeerEnv, PeerInbox, PeerInboxOptions } from "./acp-peer.types.ts";
import { openAcpPeerInbox } from "./acp-peer-inbox.service.ts";
import { canNamePeerSocket } from "./acp-peer-record.policy.ts";
import { readLauncherIdentity, startedWitnessesOf } from "./acp-process-witnesses.adapter.ts";
import { runAcpSession } from "./acp-session.service.ts";
import { createSessionRecordStore } from "./acp-session-record.adapter.ts";
import { type AcpShutdownSignals, acpShutdownSignals } from "./acp-shutdown-signals.adapter.ts";
import { createSkillCatalog } from "./acp-skills.adapter.ts";
import { createSubagentWatchPort } from "./acp-subagent-watch.adapter.ts";
import { resolveFallbackClaudeVersion } from "./acp-version.adapter.ts";
import { createWakeupWatchPort } from "./acp-wakeup-watch.adapter.ts";

/*
 * Bun-native process adapter for `seatd-pipe --acp`: wires a configurable ACP subprocess (`agy acp` by default, or
 * any `--acp-bin` agent) to `runAcpSession` from `process.stdin` to `process.stdout`.
 */

/** Where an `agy` conversation's metadata is kept as it was before its dead bridge servers were taken out. */
const AGY_ORIGINALS_DIR = "agy-originals";
const AGY_ORIGINAL_SUFFIX = ".trajectory_metadata_blob";

/** What only the default `agy` has: its transcripts, MCP catalog and rule files, the gateway's models, steering. */
function agyEdgesOf(options: {
  readonly cwd: string;
  readonly agy: AgyState;
  readonly configDir: string | undefined;
}): Partial<AcpSessionDeps> {
  const { cwd, agy, configDir } = options;
  let catalog: Pick<AcpSessionDeps, "readAgyCatalog"> = {};
  if (agy.canRead) {
    catalog = {
      readAgyCatalog: (
        names: readonly string[],
        reading?: { readonly isDescribed: boolean },
      ): Promise<readonly AgyCatalogServer[]> => readAgyCatalog(agy, names, reading),
    };
  }
  return {
    readAgyUsage: (id: string): Promise<TurnUsage | undefined> => readAgyTranscriptUsage(agy, id),
    readAgyTranscriptHead: (id: string): Promise<AgyTranscriptHead | undefined> =>
      readAgyTranscriptHead(agy, id),
    ...catalog,
    readAgyRuleFiles: (): Promise<readonly MemoryFileText[]> => readAgyRuleFiles(agy, cwd),
    readClaudeMemory: (): Promise<readonly MemoryFileText[]> =>
      readClaudeMemory({ cwd, configDir, home: Bun.env.HOME, agy }),
    subagentWatch: createSubagentWatchPort(agy),
    wakeupWatch: createWakeupWatchPort(agy),
    canSteerTurns: true,
  };
}

interface AcpProcessOptions {
  readonly bridge: AcpBridgeConfig;
  readonly launch: ClaudeLaunchArgs;
  readonly cwd: string;
  readonly agy: AgyState;
  /** Ties each command a connection's `agy` launches to its call, in a witness of that connection's own; none when left out. */
  readonly witnesses?: ConnectionWitnesses | undefined;
  /** `agy`'s MCP folder (`acp-agy-registration.adapter.ts`); none when its servers go over ACP. */
  readonly registration?: AgyRegistration | undefined;
}

/**
 * Takes a dead launcher's bridge servers out of a default `agy` conversation before it is resumed with the MCP folder,
 * keeping each conversation's first original metadata beside the session maps so it can be put back by hand.
 */
function agyUnpinOf(
  options: AcpProcessOptions,
  sessionsDir: string | undefined,
): Pick<AcpSessionDeps, "unpinAgyConversation"> {
  const { bridge } = options;
  if (!bridge.isDefaultAgy || options.registration === undefined || sessionsDir === undefined) {
    return {};
  }
  return {
    unpinAgyConversation: (id: string): Promise<AgyUnpinOutcome> =>
      unpinAgyConversation(Bun.env.HOME, id, {
        reads: bridge.agyReads,
        keepOriginal: (original: Uint8Array): FirstOriginal =>
          keepFirstOriginalSync(
            `${sessionsDir}/${AGY_ORIGINALS_DIR}`,
            `${id}${AGY_ORIGINAL_SUFFIX}`,
            original,
          ),
      }),
  };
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
  const resolve = (path: string): Promise<string | undefined> => agy.resolveOutside(path);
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
    mcpShare: await readMcpShare({ path: bridge.mcpSharePath, log, resolve }),
    ...(await hookEdgesOf({
      bridge,
      cwd,
      env: Bun.env,
      configDir,
      transcriptPathOf,
      log,
      resolve,
      witnesses: options.witnesses,
      mcpFolder: options.registration?.dir,
    })),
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
    ...(bridge.isScheduleOwner === true && { ownedScheduleClock }),
    launch: { ...launch, mcpConfigs: resolveMcpLaunchInputs(launch.mcpConfigs ?? []) },
    pid: process.pid,
    hostSessionId: Bun.env.CLAUDE_CODE_HOST_SESSION_ID,
    now: () => Date.now(),
    uuid: () => crypto.randomUUID(),
    writeLine: (line: JsonRecord): void => {
      process.stdout.write(`${JSON.stringify(line)}\n`);
    },
    log,
    realPlaceOf,
    home: Bun.env.HOME,
    carriedLaunches: options.witnesses?.carried,
    ...(await ownSetupOf(options, files)),
    startSdkBridge: startSdkMcpBridge,
    openTranscript,
    openSessionRecord: (): SessionRecordStore =>
      createSessionRecordStore({
        path: claudeSessionRecordPathOf(sessionsDir, process.pid),
        cwd,
        version: launch.version,
        hostSessionId: Bun.env.CLAUDE_CODE_HOST_SESSION_ID,
        canNamePeerSocket: canNamePeerSocket({ mode: bridge.peerSocket, env: Bun.env }),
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
    desktopModelIds: desktopModelIdsOf(bridge.restArgv),
    readGatewayModels: (): Promise<GatewayModels> => readGatewayModels(Bun.env),
    agyRegistration: options.registration,
    ...agyUnpinOf(options, sessionsDir),
    ...agySpecific,
  };
}

/** How long the launcher waits after SIGTERM before it kills an outgoing translator (`pipe-child-stop.service.ts`). */
const LAUNCHER_KILL_MS = 5000;
/** What shutdown leaves before the launcher's kill, for the synchronous end and the process's own exit. */
const LAUNCHER_KILL_MARGIN_MS = 1000;

function shutdownBoundOf(bridge: AcpBridgeConfig): number | undefined {
  if (bridge.isLaunched) {
    return LAUNCHER_KILL_MS - LAUNCHER_KILL_MARGIN_MS;
  }
  return undefined;
}

async function runAcpProcess(
  bridge: AcpBridgeConfig,
  signals: AcpShutdownSignals,
  launcher: LauncherWatch,
): Promise<void> {
  const launch = parseClaudeArgs(bridge.restArgv, {
    fallbackVersion: await resolveFallbackClaudeVersion(bridge.restArgv, Bun.env),
  });
  const cwd = process.cwd();
  const agy = createTranslatorAgyState(Bun.env.HOME, bridge.agyReads);
  const witnesses = startedWitnessesOf(bridge, { launch, log });
  signals.cleanup.add((): void => witnesses.closeAll());
  let registration: AgyRegistration | undefined;
  if (bridge.hasMcpFolder === true) {
    registration = createAgyRegistration({ env: Bun.env });
    signals.cleanup.add((): void => registration?.close());
  }
  const deps = await createAcpProcessDeps({ bridge, launch, cwd, agy, witnesses, registration });
  await runAcpSession(edgesBehind(deps, launcher), linesOfBytes(process.stdin), {
    shutdown: Promise.race([signals.requested, launcher.closing]),
    onPart: signals.cleanup.add,
  });
}

/** Runs `seatd-pipe --acp` for a Claude Desktop stream-json session. */
async function runAcp(argv: readonly string[]): Promise<number> {
  const bridge = parseAcpBridgeConfig(argv, Bun.env.HOME);
  const signals = acpShutdownSignals(shutdownBoundOf(bridge));
  // Read before anything waits: the launcher is the process it said it is, or this process's parent as it is now.
  const launcher = launcherWatchOf({
    boundMs: shutdownBoundOf(bridge),
    endWithin: signals.endWithin,
    endChildren: (): void => processAgyChildren.endAll(),
    log,
    launcher: bridge.launcher,
    identity: readLauncherIdentity,
  });
  // An end forced past its bound waits for nothing: no `agy` this process started is left behind it.
  signals.cleanup.add((): void => processAgyChildren.endAll());
  try {
    await runAcpProcess(bridge, signals, launcher);
    // Each `agy` was asked to end: the process stays until each is seen gone, and kills one that outstays the grace.
    await processAgyChildren.settle();
    return signals.exitStatus();
  } finally {
    // Whatever a step still waiting at the end made (a SessionStart hook's env file among them) goes with the process.
    signals.cleanup.runSync();
    signals.dispose();
  }
}

export { agyEdgesOf, runAcp };
