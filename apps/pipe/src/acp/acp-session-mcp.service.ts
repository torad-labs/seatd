import type {
  AcpConnection,
  AcpMcpServer,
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
import { servedToolsOf } from "./acp-context-usage.policy.ts";
import { mcpMessageRequest } from "./acp-control-frames.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import { gatewayModelsNoteForServer, gatewayModelsNoteOf } from "./acp-gateway-models.policy.ts";
import { agySystemPromptAppendOf } from "./acp-guidance.policy.ts";
import type { HookSessionState } from "./acp-hooks.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import { acpMcpServerRecordsOf, acpMcpServersOf, offServerNamesOf } from "./acp-mcp.policy.ts";
import { noteResumedServers } from "./acp-mcp-readback.service.ts";
import type { AppliedMcpServer, OwnMcpServer } from "./acp-mcp-status.types.ts";
import { claudeMemorySectionOf } from "./acp-memory.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import type { Handoff } from "./acp-open-handoff.policy.ts";
import type {
  PendingMcpCall,
  PendingPermission,
  RelayedListing,
  WakeupHooks,
} from "./acp-session-state.types.ts";
import type { QueuedUserAction, TurnSteerState } from "./acp-turn-steer.types.ts";

/*
 * MCP bridge and server-sync helpers for `seatd-pipe --acp`: owns the shared `AcpSessionState` shape, starts
 * the loopback HTTP SDK bridge, forwards `mcp_message` requests to Desktop, settles incoming `control_response`
 * replies, and applies live `mcp_set_servers` / `mcp_reconnect` updates over ACP `session/resume`.
 */

const JSON_RPC_INTERNAL_ERROR = -32_603;

type QueuedAction =
  | { readonly kind: "control"; readonly requestId: string; readonly request: JsonRecord }
  | QueuedUserAction;

interface AcpSessionState {
  readonly deps: AcpSessionDeps;
  readonly pendingPermissions: Map<string, PendingPermission>;
  readonly pendingMcpCalls: Map<string, PendingMcpCall>;
  readonly sdkManifests: Map<string, SdkMcpManifest>;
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
  permissionMode: string;
  resumeSessionId: string | undefined;
  hasEmittedSystemInit: boolean;
  /**
   * Whether the commands `agy` owns are known: it announced a roster, or answered a prompt without one. Typed
   * `/name` expansion waits for it, as `agy` may own the name.
   */
  isRosterSettled: boolean;
  pendingHandoff: Handoff | undefined;
  /** The bridge's appended system prompt, given once with the first prompt when `agy` takes no native append. */
  pendingBridgeGuidance: string | undefined;
  lastSystemPromptKey: string | undefined;
  lastSystemPromptAppend: string | undefined;
  gatewayModelsNote: string | undefined;
  hasLoadedGatewayModels: boolean;
  lastUsage: TurnUsage;
  readonly context: AcpContextState;
  contextWindowOverride: number | undefined;
  wakeup: WakeupHooks | undefined;
  isTurnRunning: boolean;
  isClosed: boolean;
  /** What SessionStart's hooks exported to `CLAUDE_ENV_FILE`, credentials stripped; `agy` and every hook get it. */
  hookEnv: Readonly<Record<string, string>>;
  readonly hookState: HookSessionState;
  ensureLive(parsedMcp: ParsedMcpServers): Promise<LiveSession | undefined>;
}

function forwardSdkMessage(
  state: AcpSessionState,
  serverName: string,
  message: JsonRecord,
): Promise<JsonRecord | undefined> {
  if (state.isClosed) {
    return Promise.resolve(undefined);
  }
  const requestId = state.deps.uuid();
  const deferred = Promise.withResolvers<JsonRecord | undefined>();
  state.pendingMcpCalls.set(requestId, { rpcId: message.id, deferred });
  state.deps.writeLine(mcpMessageRequest(requestId, { serverName, message }));
  return deferred.promise;
}

/** Closes and clears the session's loopback SDK MCP bridge if one is open. */
function closeSdkBridge(state: AcpSessionState): void {
  state.bridge?.close();
  state.bridge = undefined;
}

/** Answers every SDK MCP call still waiting on Desktop with nothing, so the bridge never holds one open. */
function settlePendingMcpCalls(state: AcpSessionState): void {
  for (const pending of state.pendingMcpCalls.values()) {
    pending.deferred.resolve(undefined);
  }
  state.pendingMcpCalls.clear();
}

function storeManifests(state: AcpSessionState, manifests: ReadonlyMap<string, SdkMcpManifest>): void {
  for (const [name, manifest] of manifests.entries()) {
    state.sdkManifests.set(name, manifest);
  }
}

async function ensureGatewayModelsNote(state: AcpSessionState): Promise<void> {
  if (state.hasLoadedGatewayModels) {
    return;
  }
  state.hasLoadedGatewayModels = true;
  if (state.deps.listGatewayModels === undefined) {
    return;
  }
  const ids = await state.deps.listGatewayModels().catch((error: unknown) => {
    state.deps.log(`seatd-pipe: could not list gateway models: ${describeError(error)}`);
    return [];
  });
  state.gatewayModelsNote = gatewayModelsNoteOf(ids);
}

async function openSdkBridgeOnce(state: AcpSessionState): Promise<SdkBridgeHandle | undefined> {
  await ensureGatewayModelsNote(state);
  if (state.isClosed) {
    return undefined;
  }
  const bridge = await state.deps.startSdkBridge({
    forward: (serverName: string, message: JsonRecord) => forwardSdkMessage(state, serverName, message),
    manifestOf: (serverName: string) => state.sdkManifests.get(serverName),
    extraInstructionsOf: (serverName: string) =>
      gatewayModelsNoteForServer(serverName, state.gatewayModelsNote),
    share: state.deps.mcpShare,
    onToolsListed: (serverName: string, toolsListResult: JsonRecord): void => {
      const tools = servedToolsOf(serverName, toolsListResult);
      state.relayedListings.set(serverName, { at: state.deps.now(), tools });
    },
    log: (line: string): void => state.deps.log(line),
  });
  if (state.isClosed) {
    bridge.close();
    return undefined;
  }
  state.bridge = bridge;
  return bridge;
}

async function ensureSdkBridge(state: AcpSessionState): Promise<SdkBridgeHandle | undefined> {
  if (state.isClosed) {
    return undefined;
  }
  if (state.bridge !== undefined) {
    return state.bridge;
  }
  if (state.bridgeOpening !== undefined) {
    return await state.bridgeOpening;
  }
  const opening = openSdkBridgeOnce(state);
  state.bridgeOpening = opening;
  try {
    return await opening;
  } finally {
    if (state.bridgeOpening === opening) {
      state.bridgeOpening = undefined;
    }
  }
}

async function resolveAcpServers(
  state: AcpSessionState,
  parsed: ParsedMcpServers,
): Promise<readonly AcpMcpServer[]> {
  storeManifests(state, parsed.manifests);
  if (parsed.sdkNames.length > 0 && state.bridge === undefined) {
    await ensureSdkBridge(state);
  }
  return acpMcpServersOf(parsed, state.bridge, state.deps.mcpShare);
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

/** Keeps the appended system-prompt bytes stable across in-session refreshes unless the servers or memory change. */
function stableSystemPromptAppendOf(state: AcpSessionState, parsed: ParsedMcpServers): string | undefined {
  const options = guidanceOptionsOf(state, parsed);
  const sorted = (names: readonly string[]): readonly string[] => [...new Set(names)].sort();
  const off = sorted(options.offServerNames ?? []);
  const key = JSON.stringify({ servers: sorted(options.sdkServerNames), off, memory: options.memory ?? "" });
  if (state.lastSystemPromptKey === key) {
    return state.lastSystemPromptAppend;
  }
  const append = agySystemPromptAppendOf(options);
  state.lastSystemPromptKey = key;
  state.lastSystemPromptAppend = append;
  return append;
}

async function refreshMcpOnResume(
  state: AcpSessionState,
  live: LiveSession,
  parsed: ParsedMcpServers,
): Promise<boolean> {
  const acpServers = await resolveAcpServers(state, parsed);
  const at = state.deps.now();
  // No append on a resume: agy would add it to what the session already holds, so the refresh sends servers alone.
  const updated = await live.connection.request("session/resume", {
    sessionId: live.acpSessionId,
    cwd: state.deps.cwd,
    mcpServers: acpMcpServerRecordsOf(acpServers),
  });
  if (updated.kind === "result") {
    noteResumedServers(
      live.mcpWatches,
      acpServers.map((server) => server.name),
      at,
    );
  }
  return updated.kind === "result";
}

function settleMcpResponse(state: AcpSessionState, requestId: string, response: JsonRecord): void {
  const mcpCall = state.pendingMcpCalls.get(requestId);
  if (mcpCall === undefined) {
    return;
  }
  state.pendingMcpCalls.delete(requestId);
  if (stringField(response, "subtype") === "success") {
    mcpCall.deferred.resolve(recordField(recordField(response, "response"), "mcp_response"));
    return;
  }
  const message = stringField(response, "error") ?? "Desktop MCP call failed";
  if (mcpCall.rpcId !== undefined) {
    mcpCall.deferred.resolve({
      jsonrpc: "2.0",
      id: mcpCall.rpcId,
      error: { code: JSON_RPC_INTERNAL_ERROR, message },
    });
    return;
  }
  mcpCall.deferred.resolve(undefined);
}

export type { AcpSessionState, QueuedAction };
export {
  closeSdkBridge,
  refreshMcpOnResume,
  resolveAcpServers,
  settleMcpResponse,
  settlePendingMcpCalls,
  stableSystemPromptAppendOf,
  storeManifests,
};
