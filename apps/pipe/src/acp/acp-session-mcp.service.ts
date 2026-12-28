import type {
  AcpMcpServer,
  AcpSessionDeps,
  AcpSessionMapping,
  AgyConnection,
  DiscoveredSkills,
  JsonRecord,
  ParsedMcpServers,
  SdkBridgeHandle,
  SdkMcpManifest,
  SessionRecord,
  TurnUsage,
} from "./acp.types.ts";
import type { BriefModelIds } from "./acp-brief.policy.ts";
import type { AcpContextState } from "./acp-context.types.ts";
import { controlError } from "./acp-control-frames.policy.ts";
import type { DesktopGrants } from "./acp-desktop-grants.service.ts";
import type { DesktopHook } from "./acp-desktop-hooks.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import type { HookSessionState } from "./acp-hooks.types.ts";
import { controlKeyOf } from "./acp-input-admission.service.ts";
import type { InteractionTrace } from "./acp-interaction.service.ts";
import type { LaunchRules } from "./acp-launch-rules.policy.ts";
import type { ExternalHttpRoutes } from "./acp-mcp-external.policy.ts";
import type { McpEvidence } from "./acp-mcp-readback.service.ts";
import type { McpShare } from "./acp-mcp-share.types.ts";
import type { ExternalHttpReadback } from "./acp-mcp-status.policy.ts";
import type { AppliedMcpServer, OwnMcpServer } from "./acp-mcp-status.types.ts";
import type { LiveSession } from "./acp-open.service.ts";
import type { EffortRefusal } from "./acp-open.types.ts";
import type { Handoff } from "./acp-open-handoff.policy.ts";
import type { OwnedSchedules } from "./acp-owned-schedules.service.ts";
import type { PermissionScope } from "./acp-permission-scope.policy.ts";
import type {
  BoundPlaces,
  PendingHookCall,
  PendingMcpCall,
  PendingPermission,
  RelayedListing,
  WaitingAsk,
  WakeupCoordinator,
  WakeupHooks,
} from "./acp-session-state.types.ts";
import type { QueuedUserAction, TurnSteerState } from "./acp-turn-steer.types.ts";

/*
 * Shared `AcpSessionState` shape, immediate-control tracking, and what the session knows of its MCP servers for
 * `seatd-pipe --agy`: Desktop's manifests, what the loopback served this `agy`, and the evidence Connectors read.
 */

interface QueuedControlAction {
  readonly kind: "control";
  readonly requestId: string;
  readonly request: JsonRecord;
  /** Identity for matching a queued resend, never for routing its reply. */
  readonly repeatKey?: string;
  /** Sent again under the id of the same request while that one was served: it holds no message past its answer. */
  readonly isRepeat?: boolean;
  /** Set while it is served from its place, until `agy` was sent it; settles as it leaves the queue (`acp-served-change.service.ts`). */
  serving?: PromiseWithResolvers<void>;
  beginMode?(): void;
}

type QueuedAction = QueuedControlAction | QueuedUserAction;

/** One `agy` generation's delivery cursor while it is adopted (`AcpSessionState.sessionMapStage`). */
interface SessionMapStage {
  readonly live: LiveSession;
  latest: AcpSessionMapping | undefined;
  isPublished: boolean;
}

interface AcpSessionState {
  readonly deps: AcpSessionDeps;
  ownedSchedules?: OwnedSchedules | undefined;
  /** The cards open on Desktop, read-only here: one opens or closes only through `acp-card-close.service.ts`. */
  readonly pendingPermissions: ReadonlyMap<string, PendingPermission>;
  /** What `agy` asked while a turn's end was being written, not asked of Desktop yet (`acp-waiting-asks.service.ts`). */
  readonly waitingAsks: Set<WaitingAsk>;
  /** The leave `agy` was given for calls of Desktop's own tools, each waiting for its MCP call. */
  readonly desktopGrants: DesktopGrants;
  launchRules?: LaunchRules;
  /** Desktop's last `permissions` write, which decides `agy`'s permission requests before a card is drawn. */
  permissionScope?: PermissionScope | undefined;
  /** The rules of that write the session could not read, which the person was told of. */
  leftOutRules?: readonly string[];
  /** The folder the session works in (`acp-session-folders.service.ts`). */
  cwd: string;
  /** The folders the person added since the session was launched. */
  addedFolders: readonly string[];
  /** Where those folders really are, by what gave them (`acp-session-places.service.ts`). */
  readonly places: BoundPlaces;
  /** The PreToolUse hooks Desktop registered at its last `initialize` (`acp-desktop-check.service.ts`). */
  desktopHooks: readonly DesktopHook[];
  /** The hook calls Desktop has not answered yet, by request id. */
  readonly pendingHookCalls: Map<string, PendingHookCall>;
  readonly pendingMcpCalls: Map<string, PendingMcpCall>;
  readonly sdkManifests: Map<string, SdkMcpManifest>;
  previousSdkManifests?: ReadonlyMap<string, SdkMcpManifest> | undefined;
  externalHttpTargets?: ExternalHttpRoutes | undefined;
  previousExternalHttpTargets?: ExternalHttpRoutes | undefined;
  /** What `agy` was last served of each relayed server's tools on this session's loopback, and when. */
  readonly relayedListings: Map<string, RelayedListing>;
  /** What each relayed server answered this `agy`'s `initialize` on the loopback, its `instructions` among it. */
  readonly relayedInitializes: Map<string, JsonRecord>;
  /** Every server the live `agy` was handed in its MCP folder, to put back when a change is refused. */
  handedServers: readonly AcpMcpServer[];
  /** Desktop's `systemPrompt` and `appendSystemPrompt` from its `initialize`, whole, for the brief. */
  desktopPrompt: string | undefined;
  /** The model ids the brief lists, or why it lists none; asked again at the next open while there are none. */
  modelIds: BriefModelIds | undefined;
  /** What waits for `agy`, in order; only `acp-scheduler.service.ts` changes it. */
  readonly queuedActions: readonly QueuedAction[];
  /** Answered by the action drain, never by a turn-result or a provisional replay. */
  drainRequests?: string[];
  identifyNext?: string | undefined;
  kickActions(): void;
  /** Immediate control replies already under way, so closing can let them land before the process ends. */
  readonly pendingImmediate: Set<Promise<void>>;
  /** `<config>/sessions/<pid>.json`, written from startup until EOF whether or not `agy` is live. */
  readonly sessionRecord: SessionRecord;
  /** The Desktop session id the record carries until `agy` opens (`--resume`, `--session-id` or a fresh id). */
  readonly earlySessionId: string;
  readonly steer: TurnSteerState;
  /** What the session took in and how each turn went, told as facts (`acp-interaction.service.ts`). */
  readonly interaction: InteractionTrace;
  /** Skills and commands on disk, read once before `agy` first opens. */
  discovered: DiscoveredSkills | undefined;
  live: LiveSession | undefined;
  /** Single-flight mutex for `ensureLiveSession`, so concurrent openers share one `agy` spawn. */
  liveOpening?: Promise<LiveSession | undefined> | undefined;
  /**
   * The delivery cursor of the `agy` generation currently being adopted, kept apart until adoption settles: a
   * self-turn that ends during open writes here instead of the durable map, so a failed adoption loses nothing.
   * `isPublished` once the adoption put it in the durable map, where that generation's cursors then go.
   */
  sessionMapStage?: SessionMapStage | undefined;
  /**
   * Every `agy` this bridge started that is not its live one: one still answering `initialize`, and one whose open
   * failed. Closing a connection ends the child, so an exit of any kind closes these, and no `agy` outlives the
   * bridge that started it.
   */
  readonly openingConnections: Set<AgyConnection>;
  unusableReason: string | undefined;
  bridge: SdkBridgeHandle | undefined;
  bridgeOpening: Promise<SdkBridgeHandle | undefined> | undefined;
  /** Which of Desktop's servers `agy` is not given: the person's own share, as they turned servers off and on since. */
  mcpShare: McpShare;
  /** The servers the person turned off in this session, one of `agy`'s own among them. */
  readonly serversOff: Set<string>;
  appliedMcp: readonly AppliedMcpServer[];
  ownMcpServers: readonly OwnMcpServer[];
  lastParsedMcp: ParsedMcpServers;
  mcpRefreshChain: Promise<void>;
  currentModel: string;
  currentEffort: string | undefined;
  /** Only a refusal of the requested level can answer the change that asked for it. */
  effortRefusal?: EffortRefusal | undefined;
  permissionMode: string;
  /** Ordered Desktop mode changes that must settle before admitting the next Desktop or peer prompt. */
  pendingMode?: Promise<void> | undefined;
  /** Each mode change not answered yet, by request id: one Desktop sends again under that id is answered with it. */
  unansweredModes?: Map<string, { readonly mode: string; readonly answered: Promise<void> }>;
  /** Outstanding attempts for each pair of Desktop request id and request body. */
  servingRequests?: Map<string, number>;
  pendingConfig?: Promise<void> | undefined;
  /**
   * The message the action runner has taken, until it is done with it: `taken` until `agy` is given it, `given` until
   * Desktop has its result, `answered` while the turn's end is still being kept.
   */
  dispatching?: { readonly entry: QueuedUserAction; phase: "taken" | "given" | "answered" } | undefined;
  /** The person's messages a Stop reached before `agy` was given them, by uuid (`acp-stop-unsent.service.ts`). */
  stoppedMessages?: Set<string>;
  /**
   * The prompt of the last Desktop turn `agy` was given, and whether an interrupt came for it since
   * (`interruptAgyTurn`): the turn ends as stopped, not given again, if the `agy` holding it is lost
   * (`stoppedAnswerOf`). Kept when the prompt is given again to an `agy` opened in place of a lost one.
   */
  promptStop?:
    | {
        readonly uuid: string;
        isStopped: boolean;
        /** The wait before `agy` is asked to go on past a call its backend dropped, and what `agy` said of the drop. */
        backoff?: { readonly reason: string; end(): void } | undefined;
      }
    | undefined;
  resumeSessionId: string | undefined;
  hasEmittedSystemInit: boolean;
  pendingHandoff: Handoff | undefined;
  /** One-shot notice told with the next prompt after `reload_skills` sees a changed skill set on a live session. */
  pendingSkillsRefresh: string | undefined;
  lastUsage: TurnUsage;
  readonly context: AcpContextState;
  wakeup: (WakeupHooks & Pick<WakeupCoordinator, "detachLive">) | undefined;
  /** True while a Desktop turn is open and drawing. Moved only by `moveTurn` (`acp-turn-phase.service.ts`). */
  readonly isTurnRunning: boolean;
  /**
   * True from the moment a turn stops taking work until its final `result` and state have been emitted. Moved only by
   * `moveTurn` (`acp-turn-phase.service.ts`).
   */
  readonly isFinalizingTurn: boolean;
  /** Dead connection retained until the owning turn has reconciled its transcript and emitted its result. */
  pendingDeadConnection?: AgyConnection | undefined;
  /** Controls waiting for the turn's result and any deferred detachment before deciding who owns them. */
  finalizationDone?: PromiseWithResolvers<void> | undefined;
  /** The state Desktop was last told (`acp-desktop-state.service.ts`), so a state is told once per change. */
  toldSessionState?: "running" | "idle" | "requires_action";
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
  /**
   * Serves `action`, a request queued before its route could serve it, when that route can serve it now, taking it
   * out of the queue; false when it must still wait its turn (`acp-session-controls.service.ts`).
   */
  serveReadyControl(action: QueuedControlAction): boolean;
  /** Wakes what waits for the cards, once the last one closed (`acp-card-close.service.ts`). */
  wakeAfterCards(): void;
}

/** Notes `request` as served under `requestId` until the returned call, when both are given. */
function noteServing(
  state: AcpSessionState,
  requestId: string | undefined,
  request: JsonRecord | undefined,
): () => void {
  if (requestId === undefined || request === undefined) {
    return (): void => undefined;
  }
  const serving: Map<string, number> = state.servingRequests ?? new Map();
  state.servingRequests = serving;
  const key = controlKeyOf(requestId, request);
  serving.set(key, (serving.get(key) ?? 0) + 1);
  return (): void => {
    const count = serving.get(key) ?? 0;
    if (count > 1) {
      serving.set(key, count - 1);
    } else {
      serving.delete(key);
    }
  };
}

/**
 * `request` as it waits in the queue. Desktop sending it again under the id of the same request while that one is
 * served makes the same request, not a change made after the messages sent since: it is served in its turn, and holds
 * none of them past the first one's answer (`holdsLaterMessages`).
 */
function queuedControlOf(
  state: AcpSessionState,
  requestId: string,
  request: JsonRecord,
): QueuedControlAction {
  const repeatKey = controlKeyOf(requestId, request);
  const isRepeat = state.servingRequests?.has(repeatKey) === true;
  return { kind: "control", requestId, request, repeatKey, isRepeat };
}

/**
 * Keeps an immediate control reply under way on the session, reporting uncaught errors if a request waits. A request
 * given with it is noted as served until then (`queuedControlOf`).
 */
function trackImmediate(
  state: AcpSessionState,
  work: Promise<void>,
  options?: { readonly requestId?: string | undefined; readonly request?: JsonRecord },
): void {
  state.pendingImmediate.add(work);
  const served = noteServing(state, options?.requestId, options?.request);
  void work.then(
    (): void => {
      state.pendingImmediate.delete(work);
      served();
    },
    (error: unknown): void => {
      state.pendingImmediate.delete(work);
      served();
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

/** `agy`'s own servers, each the person turned off in this session shown as one its config turns off. */
function ownServersOf(state: AcpSessionState): readonly OwnMcpServer[] {
  return state.ownMcpServers.map((server) => ({
    ...server,
    isDisabled: server.isDisabled || state.serversOff.has(server.name),
  }));
}

function mcpViewOf(state: AcpSessionState): McpEvidence {
  return {
    applied: state.appliedMcp,
    own: ownServersOf(state),
    toolsListedAt: (serverName: string) => state.relayedListings.get(serverName)?.at,
    externalHttpReadbackOf: (serverName: string) => externalHttpReadbackOf(state, serverName),
  };
}

export type { AcpSessionState, QueuedAction, QueuedControlAction, SessionMapStage };
export { mcpViewOf, noteServing, ownServersOf, queuedControlOf, storeManifests, trackImmediate };
