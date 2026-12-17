import type { Delivery } from "@seatd/host/process-signals.port";
import type { DaemonBuilds } from "@seatd/protocol/verb-builds";
import type { VerbArgumentMap, VerbName, WaitingVerbName } from "@seatd/protocol/verb-set.types";
import type { AttachMintCommand, AuthenticationFailure } from "#features/access/access.service.ts";
import type { MintedToken, MintRefusal } from "#features/access/attach-token.types.ts";
import type { AuthorizationDecision, AuthorizationRequest } from "#features/access/authorization.types.ts";
import type { ActivityHistoryService } from "#features/activity-history/activity-history.service.ts";
import type { ChannelService } from "#features/channels/channels.service.ts";
import type { QuiesceOutcome, QuiesceRefused } from "#features/daemon/daemon.service.ts";
import type { StoredDeclaration } from "#features/declarations/declaration.types.ts";
import type {
  DeclarationsFailure,
  DeclareInput,
  RecoverResult,
  ResumeInput,
  StartInput,
} from "#features/declarations/declarations.service.ts";
import type { SeatStartOutcome } from "#features/declarations/seat-control.port.ts";
import type { DoneService } from "#features/done/done.service.ts";
import type { ObserverCapReached } from "#features/events/event.types.ts";
import type { EventSubscription, SubscribeRequest } from "#features/events/events.service.ts";
import type { SeatObserver } from "#features/events/seat-observer.port.ts";
import type { GroupsService } from "#features/groups/groups.service.ts";
import type { HarnessProfilesCheck } from "#features/harnesses/harness-profiles-check.port.ts";
import type {
  SendFailure,
  SendReceipt,
  StoredDelivery,
  WorkBoundSend,
} from "#features/messaging/delivery.types.ts";
import type { SendMessageRequest } from "#features/messaging/messaging.service.ts";
import type { TurnInboxRepository } from "#features/messaging/turn-inbox.repository.ts";
import type { SeatRenaming } from "#features/names/seat-renaming.port.ts";
import type {
  NoScreen,
  RawPaintState,
  ScreenCapture,
  ScreenPaintOptions,
  ScreenText,
  SnapshotRow,
  ViewportPaint,
} from "#features/screen/screen.types.ts";
import type { ScreenStateClassifier } from "#features/screen/screen-state.port.ts";
import type { FirstLaunchBypass } from "#features/seats/first-launch-bypass.service.ts";
import type {
  ExitedSeatFacts,
  OutputLogRefusal,
  RespawnChange,
  RespawnFailure,
  SeatInfo,
  SeatProcessCheck,
  SeatSummary,
  SpawnedSeat,
  SpawnFailure,
} from "#features/seats/seat.service.ts";
import type { SeatGone, SeatSignal, SpawnRequest } from "#features/seats/seat.types.ts";
import type { CapacityWaitOutcome, CapacityWaitRequest } from "#features/seats/seat-capacity-wait.types.ts";
import type { EpisodeStop } from "#features/seats/seat-control.service.ts";
import type { SeatWriteFailure, WriteOptions } from "#features/seats/seat-input.types.ts";
import type { SeatIsolation } from "#features/seats/seat-isolation.port.ts";
import type { ExternalLaunch } from "#features/seats/seat-pipe.port.ts";
import type { PipeLaunches } from "#features/seats/seat-pipes.service.ts";
import type { SessionIdentity } from "#features/sessions/session-identity.port.ts";
import type { SessionResolver } from "#features/sessions/session-resolve.service.ts";
import type {
  ListedActivity,
  StatusActivityState,
  StatusFailure,
  StatusResult,
} from "#features/status/status.types.ts";
import type { DraftSubmitService } from "#features/submit/draft-submit.service.ts";
import type { SubmitFailure, SubmitReceipt } from "#features/submit/submit.service.ts";
import type { SeatUsageService } from "#features/usage/seat-usage.service.ts";
import type { WorkspacesService } from "#features/workspaces/workspaces.service.ts";
import type { AbsolutePath } from "#kernel/absolute-path.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import type { GridSize } from "#kernel/grid-size.ts";
import type { Principal } from "#kernel/principal.ts";
import type { Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { VerbContext, VerbHandler, WaitingVerbHandler } from "#kernel/verb-handler.ts";
import type { ServerAttribution } from "./attribution.port.ts";
import type { DispatchOutcome } from "./dispatch-outcome.types.ts";
import type { VerbExtension } from "./verb-extension.port.ts";

/**
 * What the server needs from access: who a token is, whether a principal may call a verb, one
 * attach mint, and releasing the session a closed connection held. Every method takes at most two
 * positional parameters; anything wider arrives as one options object.
 *
 * Revocations reach the server as deliveries, never as reads: `watchRevoked` fires its listener
 * with the invalidated principals on every revocation and reissue path (a kill's credential
 * close, a natural exit's session drop, a token reissue), and the daemon destroys the bound
 * connections. A second `revokeSeat` read would find the grants already consumed, so the server
 * never calls it.
 */
export interface ServerAccess {
  authenticate(token: string): Result<Principal, AuthenticationFailure>;
  /** Whether a principal may call a core verb or a running extension's verb, by the access its row gives it. */
  authorize(request: AuthorizationRequest): AuthorizationDecision;
  /** The live seat a token names, without spending it, or undefined (17-evaluation-layer.md section 3). */
  identify(token: string): SeatName | undefined;
  mintAttachToken(command: AttachMintCommand): Result<MintedToken, MintRefusal>;
  revokeSeat(seat: SeatName): readonly Principal[];
  releaseSession(principal: Principal): void;
  /** Calls the listener with every later invalidation. Returns the unwatch. */
  watchRevoked(listener: (revoked: readonly Principal[]) => void): () => void;
}

/**
 * What the server needs from seats: the spawn and the per-seat verbs, the rows `list` shows, and
 * the two probes dispatch answers from without touching a process: liveness, and the shell-seat
 * wall in front of submit.
 */
export interface ServerSeats {
  readonly isolation?: SeatIsolation | undefined;
  isIsolated?(seat: SeatName): boolean;
  stopIsolated?(seat: SeatName): Promise<boolean> | undefined;
  delegateTerminalReplies(seat: SeatName): (() => void) | undefined;
  /**
   * With `external`, a pipe seat, whose caller starts its process (32-pipe-seats.md). The seat never depends on the
   * calling connection: it ends when its program ends or someone stops it. Its launcher keeps the program while the
   * daemon is away and registers it again if the next daemon admits it.
   */
  spawn(request: SpawnRequest, external?: ExternalLaunch): Promise<Result<SpawnedSeat, SpawnFailure>>;
  /** Pipe seats' launches, and what their callers report of the processes they started. */
  readonly pipes: PipeLaunches;
  /** Whether the seat is a pipe seat, whose input is its caller's: write and submit refuse it. */
  isPipeSeat(seat: SeatName): boolean;
  /** `options.beforeTyping` runs once the terminal is known to take the bytes, and before they go (`SeatService.write`). */
  write(seat: SeatName, bytes: Uint8Array, options?: WriteOptions): Result<void, SeatWriteFailure>;
  resize(seat: SeatName, size: GridSize): Result<void, SeatGone>;
  signal(seat: SeatName, signal: SeatSignal): Result<void, SeatGone>;
  /** Sends `signal` to a live seat's leader by its recorded life, never its pid alone, and says what became of it. */
  signalLeader(seat: SeatName, signal: string): Result<Delivery, SeatGone>;
  /** With `episodeLabel`, only a seat whose current generation was spawned under it (`SeatService.kill`). */
  kill(seat: SeatName, episodeLabel?: string): Promise<Result<void, SeatGone>>;
  killEpisode(episode: EpisodeId): Promise<EpisodeStop>;
  /**
   * Resolves once every spawn of this seat in flight when it was asked has answered; true when
   * there was one. `stop` waits on it, so a seat still waiting for admission is stopped, not missed.
   */
  awaitSpawns(seat: SeatName): Promise<boolean>;
  list(): readonly SeatSummary[];
  isAlive(seat: SeatName): boolean;
  /** True while the seat is starting or running, and not being killed: when an attach token may be minted. */
  isAttachable(seat: SeatName): boolean;
  isShellSeat(seat: SeatName): boolean;
  /**
   * The seat a name reaches: a seat renamed while it runs answers to its new name as to the one its process was
   * launched under, which every feature keys it by (33-session-names.md section 5). Any other name is itself.
   */
  seatOf(name: SeatName): SeatName;
  /** What the seat launched under `seat` is called now, which `whoami` and a message's sender read. */
  nameOf(seat: SeatName): SeatName;
  /**
   * A live seat's labeled episode, the only kind that can be attributed. Unlabeled or exited
   * seats have no episode to journal against (`server/Dispatch.kt:755-771` skips these).
   */
  liveEpisode(seat: SeatName): { readonly episode: EpisodeId; readonly label: string } | undefined;
  liveRun(seat: SeatName): EpisodeId | undefined;
  /** One seat's facts for `seatInfo`, or undefined for a name with no seat. */
  info(seat: SeatName): Promise<SeatInfo | undefined>;
  /** Bounded current membership evidence for an external wrapper PID, or undefined for a name with no seat. */
  processCheck(input: {
    readonly seat: SeatName;
    readonly pid: number;
    readonly procStart: string;
  }): Promise<SeatProcessCheck | undefined>;
  /** Copies a live seat's output to a file from now on, or stops its copy. */
  logOutput(
    seat: SeatName,
    path: AbsolutePath | undefined,
  ): Result<AbsolutePath | undefined, OutputLogRefusal>;
  /** Ends the seat's process and spawns it again from its last spawn, changed only where asked. */
  respawn(seat: SeatName, change: RespawnChange): Promise<Result<SpawnedSeat, RespawnFailure>>;
  /** Recorded exit facts for a seat name or `seat_<episode>` id that is no longer running. */
  exitedFacts?(target: string): ExitedSeatFacts | undefined;
  /** Answers once a spawn would be admitted, at its deadline, or as its caller's connection closes (`waitCapacity`). */
  waitCapacity(request: CapacityWaitRequest): Promise<CapacityWaitOutcome>;
  /** Answers every caller waiting for a slot `quiesced`, now and from now on, so none holds the quiesce. */
  endCapacityWaits(): void;
}

/**
 * What the server needs from screens: the frame `readScreen` answers from, one paint of a
 * viewport attach, and the revision watch that repaints viewports when the screen was written
 * even though its text hash did not move (a cursor-only move, a recolor, a mode flip, a
 * synchronized-update flush). Submit's text-hash lane is separate and never touches this watch.
 * The server compares `sinceHash` opaquely itself and renders the hash to hex at the boundary,
 * so the port never parses a hash.
 */
export interface ServerScreens {
  inputModes(seat: SeatName): string | undefined;
  /** The raw display state, or none while the engine holds a synchronized update. */
  rawPaintState(seat: SeatName): RawPaintState | undefined;
  sizeOf(seat: SeatName): GridSize | undefined;
  capture(seat: SeatName, lines: number): Result<ScreenCapture, NoScreen>;
  readFrame(seat: SeatName): Result<ScreenText, NoScreen>;
  /** The frame's cells with their styles, which `readStyledScreen` renders. */
  readCells(seat: SeatName): Result<readonly SnapshotRow[], NoScreen>;
  paint(seat: SeatName, viewport: GridSize, options?: ScreenPaintOptions): Result<ViewportPaint, NoScreen>;
  /**
   * Calls the listener with the seat's new revision after every turn its screen was written.
   * Viewport streams watch; returns the unwatch. Watching a seat with no screen watches
   * nothing.
   */
  watchRevision(seat: SeatName, onRevision: (revision: number) => void): () => void;
}

/**
 * Who hears that a seat changed: its record in the registry was put or removed, or its screen was opened,
 * restored or closed. The listener runs in the same turn as the change, after it, so a read from it sees
 * the change and no state the seat passes through is missed. A waiting extension call watches here
 * (09-wire-protocol.md, Waiting verbs); returns the unwatch.
 */
export interface ServerSeatChanges {
  watch(seat: SeatName, onChange: () => void): () => void;
}

/** What the server needs from submit: the closed loop, which answers or fails on its own. */
export interface ServerSubmit {
  submit(seat: SeatName, text: string): Promise<Result<SubmitReceipt, SubmitFailure>>;
}

/**
 * What the server needs from events: one subscription per stream, the drain callback that recovers
 * a diverged observer, and the count the cap is checked against.
 */
export interface ServerEvents {
  subscribe(seat: SeatName, request: SubscribeRequest): Result<EventSubscription, ObserverCapReached>;
  observerDrained(seat: SeatName, observer: SeatObserver): void;
  observerCount(seat: SeatName): number;
  /** The streams that show the seat's screen: raw and viewport attaches, not event subscribers. */
  viewerCount(seat: SeatName): number;
  /** The seat's latest generation exited and its exit is still retained (17-evaluation-layer.md section 4). */
  hasRetainedExit(seat: SeatName): boolean;
}

/** What the server needs from the daemon: the quiesce gate it answers from, and the quiesce verb. */
export interface ServerDaemon {
  isQuiesced(): boolean;
  quiesce(): Promise<Result<QuiesceOutcome, QuiesceRefused>>;
}

/**
 * What the server needs from declarations (15-fleet-commands.md §2, §3): the durable seat template
 * and the verbs that spawn from it. Each method is the declarations service's own signature, so the
 * composition root hands the service over as it is. `stop` is not here: it is a kill, and the
 * server already asks seats for that. `get` is the one read, the probe a `sendMessage` recipient is
 * checked against when no live seat carries its name.
 */
export interface ServerDeclarations {
  declare(
    input: DeclareInput,
  ): Result<{ readonly seat: SeatName; readonly isUpdated: boolean }, DeclarationsFailure>;
  undeclare(
    seat: string,
  ): Result<{ readonly seat: SeatName; readonly isRemoved: boolean }, DeclarationsFailure>;
  get(seat: string): Result<StoredDeclaration, DeclarationsFailure>;
  start(input: StartInput): Promise<Result<SeatStartOutcome, DeclarationsFailure>>;
  resume(input: ResumeInput): Promise<Result<SeatStartOutcome, DeclarationsFailure>>;
  restart(input: ResumeInput): Promise<Result<SeatStartOutcome, DeclarationsFailure>>;
  recover(): Promise<RecoverResult>;
}

/**
 * What the server needs from messaging (15-fleet-commands.md §4): one durable enqueue that never
 * claims delivery, and one outbox row read. The pump that drives delivery belongs to the
 * composition root's timer, not to a verb.
 */
export interface ServerMessaging {
  /** With a work id, the message also makes it the running seat's current work (`seat-done`). */
  sendMessage(request: SendMessageRequest & WorkBoundSend): Result<SendReceipt, SendFailure>;
  deliveryStatus(messageId: string): StoredDelivery | undefined;
}

/** Whether the daemon knows a seat: it tracks the seat, live or exited, or holds a declaration for it. */
export interface ServerKnownSeats {
  isKnown(seat: SeatName): boolean;
}

/**
 * What the server needs from status (15-fleet-commands.md §5): one seat's sourced status object, and the
 * activity state alone of every seat `list` lists, read in one call.
 */
export interface ServerStatus {
  status(seat: SeatName): Promise<Result<StatusResult, StatusFailure>>;
  activityStatesOf(seats: readonly SeatName[]): Promise<StatusActivityState[]>;
  listedActivitiesOf(seats: readonly SeatName[]): Promise<ListedActivity[]>;
}

/**
 * Every feature capability the server and the blocks call, as the server declares it (05-ports.md). The
 * root builds each block's verbs over these, and each compiled-in extension over them too.
 */
export interface FeatureServices {
  readonly sessions?: SessionIdentity | undefined;
  /** Seat renames and everything that follows a seat's name (33-session-names.md); absent, `seatRename` refuses. */
  readonly names?: SeatRenaming | undefined;
  /** A seat's own Done and the reading of a run's end (`done`, `result`); absent, both refuse. */
  readonly done?: DoneService | undefined;
  readonly workspaces: WorkspacesService;
  readonly access: ServerAccess;
  readonly seats: ServerSeats;
  readonly screens: ServerScreens;
  readonly screenStates: ScreenStateClassifier;
  readonly seatChanges: ServerSeatChanges;
  readonly submit: ServerSubmit;
  /** Enter pressed at most once on text already in a seat's input box, which `submitDraft` answers. */
  readonly draftSubmit: DraftSubmitService;
  readonly events: ServerEvents;
  readonly daemon: ServerDaemon;
  readonly attribution: ServerAttribution;
  readonly declarations: ServerDeclarations;
  readonly messaging: ServerMessaging;
  readonly status: ServerStatus;
  readonly knownSeats: ServerKnownSeats;
  /** The daemon's named channels, which `waitFor` waits on and `signalChannel` signals. */
  readonly channels: ChannelService;
  /** Seat groups' slices: their caps, their use and their seats (28-seat-groups.md). */
  readonly groups: GroupsService;
  /** The sessions whose first matching launch runs in bypass (32-pipe-seats.md section 3). */
  readonly firstLaunchBypass: FirstLaunchBypass;
  /** The daemon's verdict on its profiles file, which `harnessProfilesCheck` answers. */
  readonly harnessProfiles: HarnessProfilesCheck;
  /** This daemon's build and its holder's while it has one, which `builds` answers. */
  builds(): DaemonBuilds;
  /** What each seat's own scope uses (28-seat-groups.md). */
  readonly usage: SeatUsageService;
  /** Each seat's record of the activity status reports (09-wire-protocol.md). */
  readonly activityHistory: ActivityHistoryService;
  /**
   * Where a seat's turn-inbox socket is under a name it answers to, which `list` and `seatInfo` show as `inbox`
   * (34-seat-inbox.md). Absent: this server has no inbox sockets, and no reply has the field.
   */
  inboxOf?(name: SeatName): string | undefined;
  /** Session references turned into seats, which `resolveSession` answers (35-durable-turn-inbox.md section 8). */
  readonly sessionResolve: SessionResolver;
  /** The turn inbox's messages, which `inboxStatus` reads (section 6.4). */
  readonly turnInbox: Pick<TurnInboxRepository, "find">;
}

/** Every core verb's handler as the dispatch runs it, keyed by the protocol table's verb names. */
export type CoreVerbRunners = {
  readonly [Name in VerbName]: VerbHandler<VerbArgumentMap[Name], DispatchOutcome>;
};

/**
 * The daemon's record of core verbs, keyed by the protocol table's verb names and typed over every verb's
 * own arguments: a verb added to the table is not built until a block hands it a handler, and each
 * handler reads the shape its parser produces (04-dependency-injection.md, Blocks). A waiting verb's
 * handler is a waiting one, so its body is given the lifetime of the connection it answers.
 */
export type CoreVerbHandlers = CoreVerbRunners & {
  readonly [Name in WaitingVerbName]: WaitingVerbHandler<VerbArgumentMap[Name], DispatchOutcome>;
};

/**
 * How a compiled-in extension is built: over the feature services, as a block's verbs are, once per
 * root (17-evaluation-layer.md section 6.3). An extension that needs less declares the narrower shape it
 * takes, and the services fit it.
 */
export type VerbExtensionFactory = (services: FeatureServices) => VerbExtension;

/** What the server's own verbs run against: every feature service, and the principal that called. */
export type ServerVerbContext = VerbContext<FeatureServices>;

/** What the server takes: the feature services, the record of core verbs, and the extensions it runs. */
export interface FeaturePorts extends FeatureServices {
  readonly verbs: CoreVerbHandlers;
  /** The extensions the daemon was configured to run, each serving its own verbs. */
  readonly extensions: readonly VerbExtension[];
}
