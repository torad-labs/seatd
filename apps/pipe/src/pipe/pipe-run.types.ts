import type { SeatdClient } from "@seatd/client/seatd-client";
import type { Membership } from "@seatd/host/containment-membership.port";
import type { PathLease } from "@seatd/host/path-lease.port";
import type { ProcessEvents } from "@seatd/host/process-events.port";
import type { ProcessFacts } from "@seatd/host/process-facts.port";
import type { SelfCommand } from "@seatd/pipe-plan/local-plan";
import type { PipeControlCommand, PipeControlOutcome } from "@seatd/protocol/pipe-control-wire";
import type { AdapterCatalog, AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import type { Result } from "@seatd/protocol/protocol-result";
import type { SeatKind } from "@seatd/protocol/seat-classification";
import type { Environment } from "@seatd/protocol/variable-names";
import type { PipeSpawnResult } from "@seatd/protocol/verb-pipe-seat-results";
import type { LauncherIdentity } from "../acp/acp-launcher-identity.policy.ts";
import type { DesktopOutput } from "./pipe-desktop.port.ts";
import type { Insertion, Relay, RelayOptions, RelaySink } from "./pipe-relay.types.ts";
import type { UnnamedSeat } from "./pipe-seat-name.service.ts";
import type { StartRecordStore } from "./pipe-start-records.port.ts";
import type { PipeTimer } from "./pipe-timer.service.ts";

/** How the program ended: its exit code, or the name of the signal that ended it. */
export interface ChildExit {
  readonly code: number | undefined;
  readonly signal: string | undefined;
}

/** A single child stream. Capture forwards any descriptor that the supervisor does not relay. */
export interface PipeChild {
  readonly pid: number;
  /** Commit a candidate only after its model switch is accepted (or rolled back). */
  commitDriver?(): void;
  /** The program's input when the launcher relays it; undefined when it has the launcher's own. */
  readonly input: RelaySink | undefined;
  /** The program's stdout when `isStdoutRelayed` was requested; otherwise capture forwards it. */
  readonly output?: AsyncIterable<Uint8Array> | undefined;
  /** Admission failed: this stdout will never be given to a relay. */
  abandonOutput?(): void;
  readonly exited: Promise<ChildExit>;
  signal(signal: string): void;
}

/**
 * What a mark says: `left` and `absent` are proofs that the wrapper did and did not get as far as running what it was
 * given; `unknown` is neither.
 */
export type StartMarkReading = "left" | "absent" | "unknown";

/** A mark the launched side leaves inside its containment, just before the program runs (`pipe-start-mark.policy.ts`). */
export interface StartMark {
  /** The command that leaves the mark and then becomes the command after it, in the same process. */
  readonly argv: readonly string[];
  read(): StartMarkReading;
  clear(): void;
}

export interface ModelSwitchController {
  readonly relayOptions: RelayOptions | undefined;
  readonly exited: Promise<ChildExit>;
  pid(): number;
  childId(): string | undefined;
  cancelScope(): string | undefined;
  replacement?(): number;
  signal(signal: string): void;
  allowSwaps(): void;
  /** What a change held until the program's work ends waits for, in words; undefined while none is held. */
  heldChange(): string | undefined;
}

export type ModelSwitchDeps = Pick<
  PipeRunDeps,
  | "self"
  | "cwd"
  | "env"
  | "err"
  | "sleep"
  | "start"
  | "hasTranscript"
  | "launcher"
  | "membershipOf"
  | "releaseScope"
  | "sessionIdOfPid"
  | "realPlaceOf"
>;

/** What the lines between a program and the caller that drives it were read as, for every program of a launch. */
export interface ProgramFacts {
  readonly catalog: AdapterCatalog;
  /** The program started last: the first is 1, and each that replaces it one more. */
  readonly generation: number;
  /** Told of the facts of a line before the line goes on. */
  onFacts(listener: (facts: readonly AdapterFact[]) => void): void;
}

/** The process host does not spawn programs. Stream setup supplies the one child factory. A test host can
 * supply its own process edge when no journal is available. */
export type PipeLaunchDeps = Omit<PipeRunDeps, "start"> & Partial<Pick<PipeRunDeps, "start">>;

/** Where a program is run that its launcher is not itself: its folder, and the PATH its name is looked up on. */
export interface ProgramPlace {
  readonly cwd: string;
  readonly path: string | undefined;
}

/**
 * The process group this launcher leads, which its program is in: whoever started the launcher gave it one of its
 * own, so a signal sent to the group reaches the program without the launcher.
 */
export interface OwnGroup {
  /** Kills every process of the group but the launcher, and again until none is left. Rejects when some stay. */
  endOthers(): Promise<void>;
  /** Whether `pid` is still the launcher's parent, as it is until it ends. */
  isStartedBy(pid: number): boolean;
}

/** What `seatd-pipe` runs over: its process's environment and folder, the daemon, and the program. */
export interface PipeRunDeps {
  readonly env: Environment;
  readonly cwd: string;
  /** The running launcher's own translator command, resolved when taking a local plan. */
  self(): SelfCommand;
  /**
   * This launcher as the host knows it, read once at its start: its pid and the start the host keeps for it, which it
   * tells each `agy` translator it starts (`acp/acp-launcher-identity.policy.ts`). None where the host has no reads.
   */
  readonly launcher?: LauncherIdentity | undefined;
  /** A line for standard error, which the caller logs. Standard output is the program's alone. */
  err(line: string): void;
  /** A connection to seatd, or why there is none. */
  connect(root: string | undefined): Promise<Result<SeatdClient, string>>;
  /**
   * Starts the program, its standard output and error the launcher's own, and its input the launcher's own too, or,
   * with `isRelayed`, a pipe the launcher writes. Throws when it cannot be started.
   */
  start(
    argv: readonly string[],
    options: {
      readonly cwd: string;
      readonly env: Record<string, string>;
      readonly isCandidate?: boolean;
      readonly nativeAdapter?: "claude-stream" | "codex";
      readonly isRelayed?: boolean;
      readonly isStdoutRelayed?: boolean;
    },
  ): PipeChild;
  /** Where the stream-json Desktop reads is written. */
  readonly desktop?: DesktopOutput;
  readonly programFacts?: ProgramFacts | undefined;
  /**
   * What launchers leave each other about `start_session` calls (`pipe-start-intent.policy.ts`); none for a launcher
   * Desktop did not start, or one with no folder to keep them in.
   */
  readonly startRecords?: StartRecordStore | undefined;
  /** Writes version output, or mirrors raw stdout for a recorded session without a Desktop bridge. */
  writeStdout?(bytes: Uint8Array): void | Promise<void>;
  /** Appends one serialized NDJSON record line when `--record <dir>` is enabled. */
  appendRecordLine?(filePath: string, text: string): void;
  /** Wall-clock milliseconds for protocol recording timestamps (defaults to `Date.now`). */
  now?(): number;
  /** The clock the launcher counts its waits on after a child it observes has died (`pipe-child-capture.adapter.ts`). */
  readonly timer: PipeTimer;
  /** A new start mark for a program started through a wrapper; none where the host cannot make one. */
  startMark?(): StartMark | undefined;
  /** What sets the CPUs named for `group`, then becomes the program; undefined where none are, or none can be set. */
  groupCpusCommand?(group: string): Promise<readonly string[] | undefined>;
  /** The launcher's own standard input, its caller's bytes as they come, read only for a relayed program. */
  callerInput(): AsyncIterable<Uint8Array>;
  /** The command's absolute path, from the folder for a path and the PATH for a bare name; undefined when none. */
  resolve(command: string, place?: ProgramPlace): string | undefined;
  /** The name a seat gets that was not given one, free among the seats seatd lists and the names it refused. */
  nameFor(input: UnnamedSeat): Promise<string>;
  /**
   * Keeps a signal that would end the launcher from landing on it, from now on. It ends the launcher only when nobody
   * has it by `onSignal` once the turn it came in is over.
   */
  guardStops(): void;
  /** Hands each signal the launcher is sent, that would end it, to `forward`, until the call it answers with. */
  onSignal(forward: (signal: string) => void): () => void;
  /**
   * Whether the process is in the containment the plan named, as the host's ContainmentMembership answers for it as
   * its own leader: `outside` once it has ended, and `unknown` when the host does not say.
   */
  membershipOf(scope: string, pid: number): Membership;
  /** The host's signals by name, each with its number there (`@seatd/host/signal-numbers`). */
  readonly signals: ReadonlyMap<string, number>;
  /** Single-writer path lease for managed action sockets on `--stream-v2` directories. */
  readonly pathLease?: PathLease | undefined;
  readonly processes?: ProcessFacts | undefined;
  /** None when the launcher is in its starter's group. */
  readonly ownGroup?: OwnGroup | undefined;
  /**
   * The processes below this launcher as the host tells of them, through the daemon at `root` or, where none runs, by
   * itself; undefined where neither can.
   */
  openProcessEvents?(root: string | undefined): Promise<ProcessEvents | undefined>;
  namePipeSource?(seat: string): void;
  /** Binds the active relayed stdin inserter into the Stream v2 managed action driver. */
  bindManagedRelay?(insert: Relay["insertManaged"], isIdle: () => boolean): void;
  /** Routes daemon `pipeInput` lines through the Stream v2 durable action ledger. */
  putManagedLine?(input: {
    readonly id: string;
    readonly line: string;
    readonly insert: Relay["insertDaemon"];
    isCurrent(): boolean;
  }): Promise<Insertion>;
  /** Routes daemon `pipeInput` control commands through the Stream v2 durable action ledger. */
  runManagedControl?(
    command: PipeControlCommand,
    runner: { execute(command: PipeControlCommand): Promise<PipeControlOutcome> },
  ): Promise<PipeControlOutcome>;
  /** The session id the running process recorded for `pid`, when the launch argv named no session to resume. */
  sessionIdOfPid(pid: number): Promise<string | undefined>;
  /** Whether a non-empty Claude transcript file already exists on disk for `sessionId`, of a session in `at.cwd`. */
  hasTranscript?(
    sessionId: string,
    at: { readonly cwd: string; readonly env: Readonly<Record<string, string | undefined>> },
  ): Promise<boolean>;
  /** A path's real place, links followed; undefined when it cannot be known. */
  realPlaceOf(path: string): string | undefined;
  /** Stops lingering descendants and unloads a transient scope unit before a swap reuses its unit name. */
  releaseScope?(scope: string, env: Record<string, string>): Promise<void>;
  sleep(ms: number): Promise<void>;
}

/** What the launcher asks of the host it runs on, chosen for its platform once, at its start. */
export interface PipeHost
  extends Pick<
    PipeRunDeps,
    "launcher" | "membershipOf" | "signals" | "pathLease" | "processes" | "ownGroup"
  > {
  readonly linuxLauncherPid?: number;
  /** The host's own events, for a launcher that no daemon tells. */
  openProcessEvents?(): ProcessEvents | undefined;
}

/** One seat's registration while its program runs: the plan seatd answered, and the connection it is held on. */
export interface Registration {
  readonly plan: PipeSpawnResult;
  /** The program and its arguments as seatd was first asked to run them, which a registration again names. */
  readonly executable: string;
  readonly args: readonly string[];
  /** The group the seat was asked to run in, which a registration again asks for too. */
  readonly group: string | undefined;
  /** The root the launcher was told to use, if any, so a reconnect finds the same daemon. */
  readonly root: string | undefined;
  /** The Claude Desktop session that started the launcher, which a registration again names too. */
  readonly hostSession: string | undefined;
  /** Optional classification (`"interactive"` default or `"worker"`), re-sent on adoption. */
  readonly kind?: SeatKind | undefined;
  /** Whether the seat is marked ephemeral, re-sent on adoption. */
  readonly isEphemeral?: boolean | undefined;
  /** Bounded key/value metadata tags, re-sent on adoption. */
  readonly tags?: Readonly<Record<string, string>> | undefined;
  client: SeatdClient | undefined;
  /** A live child was accepted on this connection, initially or after adoption. */
  onRegistered?(): void;
  onDrained?(): void;
  /** seatd refused the program since its seat was killed: the launcher ends what it runs, and itself. */
  onKilled?(): void;
  /**
   * The pid of the program running now. A model switch replaces the program under the seat, and the daemon finds the
   * session's transcript and signals the process by this pid, so a registration again names the current one.
   */
  pid: number;
  isDone: boolean;
  /** Whether the launcher already said seatd is gone, so a reconnect that keeps failing says it once. */
  isOutageSaid: boolean;
  /** Whether a model switch replaced the program, so a reconnect says the current pid to a daemon that still holds it. */
  hasReplaced: boolean;
  /** Set while a model switch is stopping the outgoing child and starting its replacement, so reconnect waits for the new pid. */
  swapInFlight?: Promise<void> | undefined;
  /** The replacement generation this launcher has reached; absent before its first replacement. */
  replacement?: number | undefined;
  /** The replacement generation the running conversation began in: the last clear's; absent before the first clear. */
  conversationSince?: number | undefined;
  /** Set once seatd permanently refused re-registration, so turn polling stops retrying on a dead seat. */
  isRefused?: boolean;
}
