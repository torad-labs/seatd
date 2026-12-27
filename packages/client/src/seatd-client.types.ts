import type { WorkflowProgramClient } from "./workflow-client.types.ts";
import type { WriteEncoding } from "@seatd/protocol/capabilities";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { AttachAck, HelloMessage, SeatEventMessage, SubscribeAck } from "@seatd/protocol/messages.types";
import type { ParseResult, Result } from "@seatd/protocol/protocol-result";
import type { SeatKind } from "@seatd/protocol/seat-classification";
import type { BypassFirstLaunchResult } from "@seatd/protocol/verb-bypass-first-launch";
import type {
  DeclareResult,
  RecoverResult,
  StartResult,
  UndeclareResult,
} from "@seatd/protocol/verb-results-lifecycle";
import type { DeliveryStatusResult, SendMessageResult } from "@seatd/protocol/verb-results-messaging";
import type { AliveResult, ListResult, QuiesceResult } from "@seatd/protocol/verb-results-roster";
import type {
  EmptyResult,
  KillResult,
  ReadScreenResult,
  ResizeResult,
  SubmitResult,
} from "@seatd/protocol/verb-results-seat-input";
import type { AttachTokenMintResult, IdentifyResult } from "@seatd/protocol/verb-results-session";
import type { SpawnResult } from "@seatd/protocol/verb-results-spawn";
import type { StatusResult } from "@seatd/protocol/verb-results-status";
import type { WhoamiResult } from "@seatd/protocol/verb-whoami";
import type {
  WorkspaceCreateArguments,
  WorkspaceDeleteArguments,
  WorkspaceDeleteResult,
  WorkspaceEditArguments,
  WorkspaceListResult,
  WorkspaceResult,
} from "@seatd/protocol/verb-workspace";
import type { ClientFailure } from "./client-failure.ts";
import type { GroupClientVerbs } from "./group-verbs.types.ts";
import type { InboxStoreClientVerbs } from "./inbox-store-verbs.types.ts";
import type { NameClientVerbs } from "./name-verbs.types.ts";
import type { ObservationClientVerbs } from "./observation-verbs.types.ts";
import type { PipeControlClientVerbs } from "./pipe-control-verbs.types.ts";
import type { SeatDoneClientVerbs } from "./seat-done-verbs.types.ts";
import type { SessionIdentityClientVerbs } from "./session-identity.types.ts";
import type { SignalLeaderClientVerbs } from "./signal-leader-verbs.types.ts";
import type { SubmitDraftClientVerbs } from "./submit-draft-verbs.types.ts";
import type { SubscribeEventsClientVerbs } from "./subscribe-events-verbs.types.ts";

/** Client-local accepted grid; never serialized onto the daemon's wire. */
export interface LocalViewport {
  readonly generation: number;
  readonly cols: number;
  readonly rows: number;
}

export type ClientEvent = SeatEventMessage & { readonly localViewport?: LocalViewport };

export interface SeatdClientOptions {
  readonly launcherKey?: string | undefined;
  /** The daemon's unix socket. */
  readonly socketPath: string;
  /** 64 hex characters. The first frame on the connection, and the only authentication there is. */
  readonly token: string;
  /** Overrides `HANDSHAKE_TIMEOUT_MS`. */
  readonly handshakeTimeoutMs?: number;
  /**
   * Overrides `REPLY_TIMEOUT_MS`. A reply that does not come in time fails its call as a transport failure
   * and ends the connection, because replies are claimed in request order and a late one could no longer
   * be told from the next request's.
   */
  readonly replyTimeoutMs?: number;
}

/**
 * A seat to spawn. The seat never depends on this client's connection: closing it, or the client exiting, leaves the
 * seat running and listed with its episode open, until its program ends or someone stops it.
 */
export interface SpawnRequest {
  readonly argv?: readonly string[];
  readonly seat: string;
  readonly provider: string;
  readonly workDir?: string;
  readonly episodeLabel?: string;
  readonly extraArgs?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly model?: string;
  /** Protocol 1's lineage: only its closed set of fields, and only alongside an episode label. */
  readonly policyLineage?: Readonly<Record<string, string>>;
  /**
   * The episode's opaque labels, at most 32, which the daemon stores and hands back on a detailed
   * exit. Protocol 1's `episodeLabel` and `policyLineage` are mapped into the same map, and a key
   * both name must agree (17-evaluation-layer.md section 1).
   */
  readonly labels?: Readonly<Record<string, string>>;
  /** Optional classification (`"interactive"` default or `"worker"`), behind `seat-classification`. */
  readonly kind?: SeatKind;
  /** Marks a short-lived automated seat (`false` default), behind `seat-classification`. */
  readonly isEphemeral?: boolean;
  /** Bounded key/value metadata tags, behind `seat-classification`. */
  readonly tags?: Readonly<Record<string, string>>;
  /**
   * The group whose slice the seat runs in, behind `seat-groups`. Sent to a daemon that does not list it, the call is
   * refused here, since it would start the seat outside the group.
   */
  readonly group?: string;
}

export interface WriteRequest {
  readonly seat: string;
  readonly bytes: string;
  /** Absent sends the bytes as UTF-8 text. `latin1` and `base64` carry raw bytes exactly. */
  readonly encoding?: WriteEncoding;
}

export interface SubmitRequest {
  readonly seat: string;
  readonly text: string;
}

export interface ResizeRequest {
  readonly seat: string;
  readonly cols: number;
  readonly rows: number;
  /** True moves this connection's crop instead of the seat's canonical grid. */
  readonly isViewport?: boolean;
  /** Tags later received events only after this resize is accepted; never sent to the daemon. */
  readonly localViewportGeneration?: number;
}

export interface GridRequest {
  readonly cols: number;
  readonly rows: number;
}

export interface AttachRequest {
  readonly seat: string;
  /**
   * Opts this frontend into canonical keyboard, mouse, focus and paste checkpoints. Absent keeps
   * legacy output semantics. Older daemons may ignore the optional `inputModes` wire field.
   */
  readonly shouldRestoreInputModes?: boolean;
  /** Only for a writable raw terminal that renders the program's terminal queries. */
  readonly shouldAnswerTerminalQueries?: boolean;
  /** Present asks for a crop of the seat's screen rather than its raw byte stream. */
  readonly viewport?: GridRequest;
}

/** The fleet's `declare` verb: what to store as the seat's declaration, a template for later starts. */
export interface DeclareRequest {
  readonly argv?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly seat: string;
  readonly provider: string;
  /** An absolute path. The daemon refuses anything else. */
  readonly workDir: string;
  readonly model?: string;
  readonly effort?: string;
  /** Left out keeps the stored arguments. An array, even an empty one, replaces them. */
  readonly extraArgs?: readonly string[];
  /**
   * Refuses when this name already has a durable declaration or live seat. A daemon that lacks
   * `declare-if-absent` is refused by this client before it receives the request.
   */
  readonly ifAbsent?: boolean | undefined;
  /**
   * The harness conversation `resume` and `restart` continue. Left out keeps the stored one. A fresh
   * start of a harness whose profile pins sessions, such as claude, pins a new one and replaces it,
   * unless the declared arguments already choose a session, which is then kept.
   */
  readonly harnessSessionId?: string;
  /**
   * An optional loopback model endpoint, for a profile that names an endpoint variable. Without one,
   * the program uses its own environment and configuration. Refused for profiles without that variable.
   */
  readonly endpoint?: string;
  /**
   * The group whose slice the seat runs in each time it starts, behind `seat-groups`. Left out keeps the stored one.
   * Sent to a daemon that does not list `seat-groups`, the call is refused here, since it would start the seat
   * outside the group.
   */
  readonly group?: string;
  /**
   * The work the seat is part of, behind `work-label`: 1 to 64 of a-z, 0-9, `.`, `_`, `/` and `-`, starting with a
   * letter or digit, which the daemon judges. Left out keeps the stored one; `shouldClearWork` takes it off. Sent to a
   * daemon that does not list `work-label`, the call is refused here.
   */
  readonly work?: string;
  /** Takes the stored work label off, sent as `clearWork`, behind `work-label`. Never sent with `work`. */
  readonly shouldClearWork?: boolean;
}

/**
 * Everything but the seat is optional, and a field left out keeps its stored value. A seat with no
 * declaration needs a provider and a workDir here, or the daemon refuses with MALFORMED.
 */
export interface StartRequest {
  readonly argv?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly seat: string;
  readonly provider?: string;
  readonly workDir?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly extraArgs?: readonly string[];
  readonly resumeSessionId?: string;
  /** The group to start the seat in, stored as its declaration's, behind `seat-groups`; left out keeps the stored one. */
  readonly group?: string;
  /** The work label stored as its declaration's, behind `work-label`, as a declare takes it; left out keeps it. */
  readonly work?: string;
  /** Takes the declaration's work label off, sent as `clearWork`, behind `work-label`. Never sent with `work`. */
  readonly shouldClearWork?: boolean;
}

export interface SendMessageRequest {
  readonly seat: string;
  readonly text: string;
  /** A repeat with the same seat and key answers with the first message rather than queueing a second. */
  readonly idempotencyKey?: string;
  /** Use the terminal for the sender's authoritative turn instead of the configured message channel. */
  readonly delivery?: "terminal";
  /**
   * The text is a person's own turn: typed into the seat's input as one paste, exactly as written, newlines kept and
   * no sender stamp, through the terminal. Refused before sending to a daemon whose hello lacks `verbatim-turn`.
   */
  readonly verbatim?: true;
  /**
   * The work this message asks for, which becomes the running seat's current work: its `done` must name it. Refused
   * before sending to a daemon whose hello lacks `seat-done`.
   */
  readonly workId?: string;
}

/**
 * One connection to the daemon. Replies come back in request order, because a request carries no
 * id, and events interleave with them on the same stream.
 *
 * Every call answers with a `Result`: a refusal from the daemon is an outcome, not an exception.
 *
 * The fleet verbs sit behind three capabilities: `seat-lifecycle` for declare through recover,
 * `seat-messaging` for sendMessage and deliveryStatus, `seat-status` for status. A daemon from before
 * 10e advertises them as `fleet-lifecycle`, `fleet-messaging` and `fleet-status`, and a seatd name
 * answers for either (18-names.md section 5). A daemon that never advertised one refuses its verbs,
 * and `hasCapability` says up front whether it will.
 */
export interface SeatdClient
  extends ProgramVerbs,
    SessionIdentityClientVerbs,
    GroupClientVerbs,
    NameClientVerbs,
    InboxStoreClientVerbs,
    ObservationClientVerbs,
    PipeControlClientVerbs,
    SubmitDraftClientVerbs,
    SeatDoneClientVerbs,
    SignalLeaderClientVerbs,
    SubscribeEventsClientVerbs {
  /** Durable shared structure, behind `workspaces`; selection and focus stay local to this viewer. */
  workspaceList(): Promise<Result<WorkspaceListResult, ClientFailure>>;
  workspaceGet(workspaceId: string): Promise<Result<WorkspaceResult, ClientFailure>>;
  workspaceCreate(args: WorkspaceCreateArguments): Promise<Result<WorkspaceResult, ClientFailure>>;
  workspaceEdit(args: WorkspaceEditArguments): Promise<Result<WorkspaceResult, ClientFailure>>;
  workspaceDelete(args: WorkspaceDeleteArguments): Promise<Result<WorkspaceDeleteResult, ClientFailure>>;
  /** What the daemon said when it accepted the token. */
  readonly hello: HelloMessage;
  readonly isOpen: boolean;
  /**
   * True when the daemon advertised the capability at connect time, under the name asked for or, for a
   * seatd name, under the old name it replaced.
   */
  hasCapability(capability: string): boolean;

  spawn(request: SpawnRequest): Promise<Result<SpawnResult, ClientFailure>>;
  write(request: WriteRequest): Promise<Result<EmptyResult, ClientFailure>>;
  submit(request: SubmitRequest): Promise<Result<SubmitResult, ClientFailure>>;
  readScreen(seat: string, sinceHash?: string): Promise<Result<ReadScreenResult, ClientFailure>>;
  resize(request: ResizeRequest): Promise<Result<ResizeResult, ClientFailure>>;
  signal(seat: string, sig: string): Promise<Result<EmptyResult, ClientFailure>>;
  /**
   * With `episodeLabel`, behind `kill-episode-label`: the daemon kills the seat only if its current
   * generation was spawned under exactly that label, and otherwise answers `{isKilled: false}` and
   * changes nothing. A daemon without the capability ignores the label and kills the seat, whichever
   * generation it is, so against one the label is never sent: the call is refused here with
   * `MALFORMED` and the seat is left alone. `hasCapability("kill-episode-label")` says up front.
   */
  kill(seat: string, episodeLabel?: string): Promise<Result<KillResult, ClientFailure>>;
  attach(request: AttachRequest): Promise<Result<AttachAck, ClientFailure>>;
  /**
   * With `isExitDetailed`, sends `exitDetail: true`, behind `exit-detail`: the exit event adds the
   * episode's end, the pid and the labels, and a retained exit arrives right after the ack.
   */
  subscribe(seat: string, options?: SubscribeOptions): Promise<Result<SubscribeAck, ClientFailure>>;
  list(): Promise<Result<ListResult, ClientFailure>>;
  alive(seat: string): Promise<Result<AliveResult, ClientFailure>>;
  whoami(): Promise<Result<WhoamiResult, ClientFailure>>;
  /** Sends the `attach_token_mint` verb. */
  mintAttachToken(seat: string): Promise<Result<AttachTokenMintResult, ClientFailure>>;
  quiesce(): Promise<Result<QuiesceResult, ClientFailure>>;
  /**
   * Sends any verb, core or an extension's, and reads its reply with `read`. A daemon that does not
   * run the extension answers its verb MALFORMED as an unknown verb (17-evaluation-layer.md section 6).
   */
  call<Value>(verb: string, options: CallOptions<Value>): Promise<Result<Value, ClientFailure>>;

  declare(request: DeclareRequest): Promise<Result<DeclareResult, ClientFailure>>;
  /** Removes the stored declaration. A live seat keeps running, since a declaration is a template. */
  undeclare(seat: string): Promise<Result<UndeclareResult, ClientFailure>>;
  /** Refused with SPAWN_FAILED when the seat is already live. */
  start(request: StartRequest): Promise<Result<StartResult, ClientFailure>>;
  stop(seat: string): Promise<Result<KillResult, ClientFailure>>;
  /** Spawns with the provider's resume arguments. Refused with SPAWN_FAILED when the seat is live. */
  resume(seat: string, sessionId?: string): Promise<Result<StartResult, ClientFailure>>;
  /** Kills the live seat if there is one, then spawns with the provider's resume arguments. */
  restart(seat: string, sessionId?: string): Promise<Result<StartResult, ClientFailure>>;
  /** Spawns fresh every declared seat that is not live. One seat failing does not stop the rest. */
  recover(): Promise<Result<RecoverResult, ClientFailure>>;
  /**
   * Records the one-shot fact that the session's first matching launch runs in bypass
   * (32-pipe-seats.md section 3). The daemon holds it for ten minutes, hands it once to the matching
   * `pipeSpawn`, and forgets it there.
   */
  bypassOnFirstLaunch(session: string): Promise<Result<BypassFirstLaunchResult, ClientFailure>>;
  /** Queues the message. The receipt says it was accepted, never that it was delivered. */
  sendMessage(request: SendMessageRequest): Promise<Result<SendMessageResult, ClientFailure>>;
  /** The outbox row, with the reason the daemon's last confirmation poll left it actuated when it recorded one. */
  deliveryStatus(
    messageId: string,
    change?: { afterState: string; timeoutMs: number },
  ): Promise<Result<DeliveryStatusResult, ClientFailure>>;
  /** Takes back a message nothing was sent of, as its sender or the host. Refused, saying why, for any other. */
  withdrawMessage(messageId: string): Promise<Result<{ readonly messageId: string }, ClientFailure>>;
  status(seat: string): Promise<Result<StatusResult, ClientFailure>>;
  /**
   * Which live seat a token names, behind `token-identify`. The host, a configured role and a seat
   * may ask. Any token that names no live seat is refused with PRINCIPAL_DENIED.
   */
  identify(token: string): Promise<Result<IdentifyResult, ClientFailure>>;

  /**
   * Every event this connection receives, from a subscribe or an attach, in arrival order. One
   * consumer: a second concurrent iterator would take the first one's place. The stream ends when
   * the connection does.
   */
  events(): AsyncGenerator<ClientEvent, void, void>;

  /**
   * Why the connection ended, once it has: the daemon closing it, a socket error, a protocol fault, a
   * reply that came too late, or `close`. The first cause is kept. Undefined while the connection is open.
   */
  readonly failure: ClientFailure | undefined;
  /**
   * Stops reading the daemon's socket, so what it sends waits in the daemon, where its limits apply,
   * instead of in this process. A consumer that falls behind calls it, and `resumeReads` once it has
   * caught up. Replies wait too: a call made while reads are paused answers once they resume, and its reply
   * time keeps running meanwhile.
   */
  pauseReads(): void;
  /** Reads the socket again after `pauseReads`. */
  resumeReads(): void;

  /** Ends the connection. In-flight calls answer with a closed failure. */
  close(): void;
}

/** What `call` sends with its verb, and how it reads the reply. */
export interface CallOptions<Value> extends Pick<ResizeRequest, "localViewportGeneration"> {
  readonly args?: JsonObject;
  read(result: JsonValue): ParseResult<Value>;
}

/** Where `callWaiting` connects, and how long its handshake may take. Its reply time follows from its deadline. */
export type WaitingCallConnection = Pick<SeatdClientOptions, "socketPath" | "token" | "handshakeTimeoutMs">;

/** One waiting verb's call, which `callWaiting` sends on a connection of its own (09-wire-protocol.md, Waiting verbs). */
export interface WaitingCallRequest<Value> {
  readonly verb: string;
  /** The verb's own arguments. Its `timeoutMs` is set from `timeoutMs` below, over any given here. */
  readonly args?: JsonObject;
  /** The wait's deadline in milliseconds, from 0 to `MAX_WAIT_MS`. The daemon answers by then and its grace. */
  readonly timeoutMs: number;
  read(result: JsonValue): ParseResult<Value>;
  /** Aborting it closes the call's connection, which ends the wait in the daemon as a dropped connection. */
  readonly signal?: AbortSignal;
  /** How much longer than the deadline and the daemon's grace the reply may take to arrive. Overrides `WAIT_REPLY_SLACK_MS`. */
  readonly replySlackMs?: number;
}

export interface SubscribeOptions {
  readonly isExitDetailed?: boolean;
  /**
   * Behind `silent-for`: the stream also carries `silent` once the seat printed nothing for this many
   * milliseconds, and `resumed` when it prints again. Refused `BACKEND_DENIED` by a daemon without it.
   */
  readonly silentForMs?: number;
  readonly shouldWatchActivity?: boolean;
}

interface ProgramVerbs {
  readonly runProgram: WorkflowProgramClient["run"];
  readonly listPrograms: WorkflowProgramClient["list"];
  readonly inspectProgram: WorkflowProgramClient["show"];
  readonly stopProgram: WorkflowProgramClient["cancel"];
  readonly replayProgram: WorkflowProgramClient["replay"];
  readonly programMenu: WorkflowProgramClient["menu"];
  readonly chooseProgram: WorkflowProgramClient["select"];
  readonly programEvents: WorkflowProgramClient["deltas"];
  readonly ackProgramEvents: WorkflowProgramClient["ack"];
  readonly programs: WorkflowProgramClient;
}
