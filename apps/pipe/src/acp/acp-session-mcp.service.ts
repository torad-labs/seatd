import type {
  AcpConnection,
  AcpSessionDeps,
  AgyCommand,
  DiscoveredSkills,
  JsonRecord,
  ParsedMcpServers,
  SdkBridgeHandle,
  SdkMcpManifest,
  SessionRecordStore,
  TurnUsage,
} from "./acp.types.ts";
import type { AcpContextState } from "./acp-context.types.ts";
import { controlError } from "./acp-control-frames.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import { agySystemPromptAppendOf } from "./acp-guidance.policy.ts";
import type { HookSessionState } from "./acp-hooks.types.ts";
import { offServerNamesOf } from "./acp-mcp.policy.ts";
import type { ExternalHttpRoutes } from "./acp-mcp-external.policy.ts";
import type { McpEvidence } from "./acp-mcp-readback.service.ts";
import { toolNamesOf } from "./acp-mcp-share.policy.ts";
import type { ExternalHttpReadback } from "./acp-mcp-status.policy.ts";
import type { AppliedMcpServer, OwnMcpServer } from "./acp-mcp-status.types.ts";
import { claudeMemorySectionOf } from "./acp-memory.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import type { Handoff } from "./acp-open-handoff.policy.ts";
import type { OwnedSchedules } from "./acp-owned-schedules.service.ts";
import type {
  PendingMcpCall,
  PendingPermission,
  RelayedListing,
  WakeupCoordinator,
  WakeupHooks,
} from "./acp-session-state.types.ts";
import type { QueuedUserAction, TurnSteerState } from "./acp-turn-steer.types.ts";

/*
 * Shared `AcpSessionState` shape, immediate-control tracking, and MCP server-sync helpers for `seatd-pipe --acp`:
 * resolves external + loopback SDK bridge servers, caches the appended system prompt across refreshes, and applies
 * live `mcp_set_servers` / `mcp_reconnect` updates over ACP `session/resume`.
 */

type QueuedAction =
  | { readonly kind: "control"; readonly requestId: string; readonly request: JsonRecord }
  | QueuedUserAction;

interface AcpSessionState {
  readonly deps: AcpSessionDeps;
  ownedSchedules?: OwnedSchedules | undefined;
  readonly pendingPermissions: Map<string, PendingPermission>;
  readonly approvedSessionPlaces: Set<string>;
  readonly pendingMcpCalls: Map<string, PendingMcpCall>;
  readonly sdkManifests: Map<string, SdkMcpManifest>;
  externalHttpTargets?: ExternalHttpRoutes | undefined;
  previousExternalHttpTargets?: ExternalHttpRoutes | undefined;
  /** What `agy` was last served of each relayed server's tools on this session's loopback, and when. */
  readonly relayedListings: Map<string, RelayedListing>;
  readonly queuedActions: QueuedAction[];
  kickActions(): void;
  /** Immediate control replies already under way, so closing can let them land before the process ends. */
  readonly pendingImmediate: Set<Promise<void>>;
  /** `<config>/sessions/<pid>.json`, written from startup until EOF whether or not `agy` is live. */
  readonly sessionRecord: SessionRecordStore;
  /** The Desktop session id the record carries until `agy` opens (`--resume`, `--session-id` or a fresh id). */
  readonly earlySessionId: string;
  readonly steer: TurnSteerState;
  /** Skills and commands on disk, read once before `agy` first opens. */
  discovered: DiscoveredSkills | undefined;
  live: LiveSession | undefined;
  /** Single-flight mutex for `ensureLiveSession`, so concurrent openers share one `agy` spawn. */
  liveOpening?: Promise<LiveSession | undefined> | undefined;
  /**
   * Every `agy` this bridge started that is not its live one: one still answering `initialize`, and one whose open
   * failed. Closing a connection ends the child, so an exit of any kind closes these, and no `agy` outlives the
   * bridge that started it.
   */
  readonly openingConnections: Set<AcpConnection>;
  unusableReason: string | undefined;
  bridge: SdkBridgeHandle | undefined;
  bridgeOpening: Promise<SdkBridgeHandle | undefined> | undefined;
  commands: readonly AgyCommand[];
  appliedMcp: readonly AppliedMcpServer[];
  ownMcpServers: readonly OwnMcpServer[];
  lastParsedMcp: ParsedMcpServers;
  mcpRefreshChain: Promise<void>;
  currentModel: string;
  currentEffort: string | undefined;
  permissionMode: string;
  resumeSessionId: string | undefined;
  hasEmittedSystemInit: boolean;
  /**
   * Whether the commands `agy` owns are known: it announced a roster, or answered a prompt without one. Typed
   * `/name` expansion waits for it, as `agy` may own the name.
   */
  isRosterSettled: boolean;
  /** Resolves once `agy` announces its roster or the roster is settled, waking turn 1's bounded settle wait. */
  rosterSettled: PromiseWithResolvers<void>;
  pendingHandoff: Handoff | undefined;
  /** The bridge's appended system prompt, given once with the first prompt when `agy` takes no native append. */
  pendingBridgeGuidance: string | undefined;
  /** One-shot notice prepended to the next prompt after `reload_skills` sees a changed skill set on a live session. */
  pendingSkillsRefresh: string | undefined;
  lastSystemPromptKey: string | undefined;
  lastSystemPromptAppend: string | undefined;
  gatewayModelsNote: string | undefined;
  hasLoadedGatewayModels: boolean;
  lastUsage: TurnUsage;
  readonly context: AcpContextState;
  contextWindowOverride: number | undefined;
  wakeup: (WakeupHooks & Pick<WakeupCoordinator, "detachLive">) | undefined;
  isTurnRunning: boolean;
  /** True once the active turn has drawn model output or a tool call, disabling silent dead-`agy` retry. */
  hasTurnDrawnOutput: boolean;
  isClosed: boolean;
  /** Serializes transcript flushes from detached dead sessions before a reopening session reads the transcript. */
  pendingTranscriptFlush: Promise<void>;
  /** Queued inbox message UUIDs currently persisting cancellation, mapped to their waiting control request IDs. */
  readonly cancellingMessageUuids: Map<string, string[]>;
  /** What SessionStart's hooks exported to `CLAUDE_ENV_FILE`, credentials stripped; `agy` and every hook get it. */
  hookEnv: Readonly<Record<string, string>>;
  readonly hookState: HookSessionState;
  ensureLive(parsedMcp: ParsedMcpServers): Promise<LiveSession | undefined>;
}

/** Keeps an immediate control reply under way on the session, reporting uncaught errors if a request waits. */
function trackImmediate(
  state: AcpSessionState,
  work: Promise<void>,
  options?: { readonly requestId?: string | undefined },
): void {
  state.pendingImmediate.add(work);
  void work.then(
    (): void => {
      state.pendingImmediate.delete(work);
    },
    (error: unknown): void => {
      state.pendingImmediate.delete(work);
      const message = describeError(error);
      state.deps.log(`seatd-pipe: immediate control failed: ${message}`);
      if (options?.requestId !== undefined && !state.isClosed) {
        state.deps.writeLine(controlError(options.requestId, message));
      }
    },
  );
}

function storeManifests(state: AcpSessionState, manifests: ReadonlyMap<string, SdkMcpManifest>): void {
  for (const [name, manifest] of manifests.entries()) {
    state.sdkManifests.set(name, manifest);
  }
}

/** Desktop's MCP servers and the user's memory as `agy`'s appended system prompt gives them, the share applied. */
function guidanceOptionsOf(
  state: AcpSessionState,
  parsed: ParsedMcpServers,
): Parameters<typeof agySystemPromptAppendOf>[0] {
  const offServerNames = offServerNamesOf(parsed, state.deps.mcpShare);
  const off = new Set(offServerNames);
  return {
    sdkServerNames: parsed.sdkNames.filter((name) => !off.has(name)),
    manifests: state.sdkManifests,
    share: state.deps.mcpShare,
    offServerNames,
    memory: claudeMemorySectionOf(state.context.claudeMemory),
  };
}

/** Keeps the appended system-prompt bytes stable across in-session refreshes unless servers, tools, or memory change. */
function stableSystemPromptAppendOf(state: AcpSessionState, parsed: ParsedMcpServers): string | undefined {
  const options = guidanceOptionsOf(state, parsed);
  const sorted = (names: readonly string[]): readonly string[] => [...new Set(names)].sort();
  const servers = sorted(options.sdkServerNames);
  const off = sorted(options.offServerNames ?? []);
  const manifestTools = servers.map((name) => [
    name,
    toolNamesOf(state.sdkManifests.get(name)?.toolsListResult),
  ]);
  const key = JSON.stringify({ servers, off, manifestTools, memory: options.memory ?? "" });
  if (state.lastSystemPromptKey === key) {
    return state.lastSystemPromptAppend;
  }
  const append = agySystemPromptAppendOf(options);
  state.lastSystemPromptKey = key;
  state.lastSystemPromptAppend = append;
  return append;
}

/** During refresh, status belongs to the last accepted route until agy accepts the proposed one. */
function externalHttpReadbackOf(
  state: AcpSessionState,
  serverName: string,
): ExternalHttpReadback | undefined {
  const routes = state.previousExternalHttpTargets ?? state.externalHttpTargets;
  const active = routes?.get(serverName);
  if (active !== undefined) {
    return { toolsListResult: state.bridge?.listedExternalToolsOf?.(active.target) };
  }
  return undefined;
}

function mcpViewOf(state: AcpSessionState): McpEvidence {
  return {
    applied: state.appliedMcp,
    own: state.ownMcpServers,
    toolsListedAt: (serverName: string) => state.relayedListings.get(serverName)?.at,
    externalHttpReadbackOf: (serverName: string) => externalHttpReadbackOf(state, serverName),
  };
}

export type { AcpSessionState, QueuedAction };
export { mcpViewOf, stableSystemPromptAppendOf, storeManifests, trackImmediate };
