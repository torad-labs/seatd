import {
  type AgyUnpinOutcome,
  unpinAgyConversation,
} from "../adapters/agy-state/agy-pinned-servers.sqlite.ts";
import type { AgyState } from "../adapters/agy-state/agy-state.adapter.ts";
import {
  type FirstOriginal,
  keepFirstOriginalSync,
} from "../adapters/host-files/first-original-file.adapter.ts";
import { privateSettings, resolveMcpLaunchInputs } from "../adapters/host-files/mcp-launch-files.adapter.ts";
import { realPlaceOf } from "../adapters/host-files/real-place.adapter.ts";
import { desktopOwner, desktopPrint } from "../drivers/agy/agy-owner.adapter.ts";
import { agyRosterReader } from "../drivers/agy/agy-roster.adapter.ts";
import { runDirect } from "../stream/direct-pipe.adapter.ts";
import { runAgyDesktop } from "../stream/pipe-agy-desktop.service.ts";
import { launchLookup } from "../translators/desktop-lookup.policy.ts";
import type { AcpSessionDeps, ClaudeLaunchArgs, JsonRecord, SessionRecordStore } from "./acp.types.ts";
import { processAgyChildren } from "./acp-agy-children.adapter.ts";
import { agyEdgesOf } from "./acp-agy-edges.adapter.ts";
import { type AgyRegistration, createAgyRegistration } from "./acp-agy-registration.adapter.ts";
import { createTranslatorAgyState } from "./acp-agy-state.adapter.ts";
import { parseClaudeArgs } from "./acp-args.policy.ts";
import { type AcpBridgeConfig, parseAcpBridgeConfig } from "./acp-bridge-config.policy.ts";
import type { ConnectionWitnesses } from "./acp-connection-witnesses.adapter.ts";
import { createContextBaselineStore } from "./acp-context.adapter.ts";
import {
  claudeSessionRecordPathOf,
  createSessionMapStore,
  linesOfBytes,
  translatorFilesOf,
} from "./acp-files.adapter.ts";
import { forkedLaunchOf } from "./acp-fork.service.ts";
import { readGatewayModels } from "./acp-gateway-models.adapter.ts";
import type { GatewayModels } from "./acp-gateway-models.policy.ts";
import { hookEdgesOf } from "./acp-hook-edges.adapter.ts";
import { interactionWitnessOf } from "./acp-interaction-witness.adapter.ts";
import { startSdkMcpBridge } from "./acp-mcp-bridge.adapter.ts";
import { readMcpShare } from "./acp-mcp-share.adapter.ts";
import { desktopModelIdsOf } from "./acp-model-ids.policy.ts";
import { readOwnMcpServers } from "./acp-own-mcp.adapter.ts";
import { ownedScheduleClock } from "./acp-owned-schedules.service.ts";
import { edgesBehind, type LauncherWatch, launcherWatchOf } from "./acp-parent-watch.adapter.ts";
import type { PeerEnv, PeerInbox, PeerInboxOptions } from "./acp-peer.types.ts";
import { openAcpPeerInbox } from "./acp-peer-inbox.service.ts";
import { canNamePeerSocket } from "./acp-peer-record.policy.ts";
import { readLauncherIdentity, startedWitnessesOf } from "./acp-process-witnesses.adapter.ts";
import { recordWireOf } from "./acp-record-wire.service.ts";
import { runAcpSession } from "./acp-session.service.ts";
import { createSessionRecordStore } from "./acp-session-record.adapter.ts";
import { type AcpShutdownSignals, acpShutdownSignals } from "./acp-shutdown-signals.adapter.ts";
import { createSkillCatalog } from "./acp-skills.adapter.ts";
import { resolveFallbackClaudeVersion } from "./acp-version.adapter.ts";
import { workFoldersOf } from "./acp-work-folders.adapter.ts";

/*
 * Bun-native process adapter for `seatd-pipe --agy`: runs one `agy` session (`runAcpSession`) from `process.stdin` to
 * `process.stdout`, for Desktop or for an adapter.
 */

/** Where an `agy` conversation's metadata is kept as it was before its dead bridge servers were taken out. */
const AGY_ORIGINALS_DIR = "agy-originals";
const AGY_ORIGINAL_SUFFIX = ".trajectory_metadata_blob";

interface AcpProcessOptions {
  readonly bridge: AcpBridgeConfig;
  readonly launch: ClaudeLaunchArgs;
  readonly cwd: string;
  readonly agy: AgyState;
  /** Ties each command a connection's `agy` launches to its call, in a witness of that connection's own. */
  readonly witnesses: ConnectionWitnesses;
  /** `agy`'s MCP folder (`acp-agy-registration.adapter.ts`). */
  readonly registration: AgyRegistration;
  /** Whether the host's watches tell of a write inside a file (`composition/platform.ts`). */
  readonly canSeeWrites?: boolean;
}

/**
 * Takes a dead launcher's bridge servers out of an `agy` conversation before it is resumed with the MCP folder,
 * keeping each conversation's first original metadata beside the session maps so it can be put back by hand.
 */
function agyUnpinOf(sessionsDir: string | undefined): Pick<AcpSessionDeps, "unpinAgyConversation"> {
  if (sessionsDir === undefined) {
    return {};
  }
  return {
    unpinAgyConversation: (id: string): Promise<AgyUnpinOutcome> =>
      unpinAgyConversation(Bun.env.HOME, id, {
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
  let path = override;
  if (override !== undefined && !override.startsWith("/")) {
    path = `${cwd}/${override}`;
  }
  return readOwnMcpServers(agy, path, log);
}

/** The person's own Claude setup: the MCP share and settings hooks, read once at start, skills and their folders. */
async function ownSetupOf(
  options: AcpProcessOptions,
  files: ReturnType<typeof translatorFilesOf>,
): Promise<
  Pick<AcpSessionDeps, "workFolders" | "discoverSkills" | "mcpShare" | "hooks" | "hooksListing" | "startAgy">
> {
  const { bridge, cwd, agy } = options;
  const { configDir, transcriptPathOf } = files;
  const resolve = (path: string): Promise<string | undefined> => agy.resolveOutside(path);
  const skillCatalog = createSkillCatalog({
    get cwd(): string {
      return files.cwd;
    },
    configDir,
    homeDir: Bun.env.HOME,
    pluginDir: Bun.env.CLAUDE_CODE_DESKTOP_SKILLS_PLUGIN_DIR,
    log,
    realPathOf: resolve,
  });
  return {
    workFolders: workFoldersOf({
      home: Bun.env.HOME,
      configDir,
      moveSession: files.moveSession,
      resolve,
    }),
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
      agy,
      witnesses: options.witnesses,
      mcpFolder: options.registration.dir,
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
  const begun = await forkedLaunchOf(launch, { openTranscript, uuid: () => crypto.randomUUID() });
  return {
    cwd,
    prefix: bridge.prefix,
    ...(bridge.isScheduleOwner === true && { ownedScheduleClock }),
    launch: { ...begun, mcpConfigs: resolveMcpLaunchInputs(launch.mcpConfigs ?? []) },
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
    carriedLaunches: options.witnesses.carried,
    ...(await ownSetupOf(options, files)),
    startSdkBridge: startSdkMcpBridge,
    openTranscript,
    openSessionRecord: (): SessionRecordStore =>
      createSessionRecordStore({
        path: claudeSessionRecordPathOf(sessionsDir, process.pid),
        get cwd(): string {
          return files.cwd;
        },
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
    ...agyUnpinOf(sessionsDir),
    readAgyRoster: agyRosterReader({
      binary: bridge.binary,
      env: Bun.env,
      children: processAgyChildren,
      retryPasswordStore: agy.retryPasswordStore,
      log,
    }),
    ...agyEdgesOf({ files, agy, configDir, canSeeWrites: options.canSeeWrites === true }),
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
  host: { readonly canSeeWrites: boolean },
): Promise<void> {
  // Read before anything is started here, so no child is given the witness file's name.
  const observeInteraction = interactionWitnessOf(process.env, log);
  const launch = parseClaudeArgs(bridge.restArgv, {
    fallbackVersion: await resolveFallbackClaudeVersion(bridge.restArgv, Bun.env),
  });
  const standard = desktopOwner(bridge, launch);
  if (standard || bridge.isDirect === true || bridge.isInteractive === true || desktopPrint(bridge, launch)) {
    await runDirect({
      lookup: launchLookup(bridge.restArgv, Bun.env.ENABLE_TOOL_SEARCH, privateSettings),
      isStandIn: bridge.isLaunched,
      isScheduleOwner: bridge.isScheduleOwner === true,
      isInteractive: Boolean(standard) || bridge.isInteractive === true,
      ...(standard && { standard }),
      prefix: bridge.prefix,
      binary: bridge.binary,
      launch,
      log,
      shutdown: Promise.race([signals.requested, launcher.closing]),
      cleanup: signals.cleanup,
    });
    return;
  }
  const cwd = process.cwd();
  const agy = createTranslatorAgyState(Bun.env.HOME);
  const witnesses = startedWitnessesOf(bridge, { launch, log });
  signals.cleanup.add((): void => witnesses.closeAll());
  const registration = createAgyRegistration({ env: Bun.env, log });
  signals.cleanup.add((): void => registration.close());
  const deps = await createAcpProcessDeps({ bridge, launch, cwd, agy, witnesses, registration, ...host });
  const edges = edgesBehind({ ...deps, observeInteraction }, launcher);
  const lines = linesOfBytes(process.stdin);
  const options = {
    shutdown: Promise.race([signals.requested, launcher.closing]),
    onPart: signals.cleanup.add,
  };
  if (bridge.isRecorded === true) {
    const wire = recordWireOf(edges);
    await runAcpSession(wire.deps, wire.read(lines), options);
    return;
  }
  await runAgyDesktop(edges, lines, options);
}

/** Runs `seatd-pipe --agy` for a Claude Desktop stream-json session, on a host whose watches may tell of writes. */
async function runAcp(argv: readonly string[], host: { readonly canSeeWrites: boolean }): Promise<number> {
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
    await runAcpProcess(bridge, signals, launcher, host);
    // Each `agy` was asked to end: the process stays until each is seen gone, and kills one that outstays the grace.
    await processAgyChildren.settle();
    // A shutdown that ran its course exits cleanly; only a forced end exits with the signal's status.
    return 0;
  } finally {
    // Whatever a step still waiting at the end made (a SessionStart hook's env file among them) goes with the process.
    signals.cleanup.runSync();
    signals.dispose();
  }
}

export { runAcp };
