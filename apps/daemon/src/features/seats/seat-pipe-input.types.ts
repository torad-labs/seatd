import type { Clock } from "#kernel/clock.port.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import type { PipeTarget } from "#kernel/pipe-target.ts";
import type { Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";

/** What a pipe message takes from the current child: its target, replacement generation, and whether one is awaited. */
interface PipeTargetSnapshot {
  readonly target: PipeTarget | undefined;
  readonly generation: number;
  readonly isPending: boolean;
}

/** The replacement generation an ask came from, absent from older launchers. */
interface ReplacementOptions {
  readonly replacement?: number | undefined;
}

/** What the launcher said of a replacement that is over, or of the program it registers. */
interface EndedOptions extends ReplacementOptions {
  /** The generation the running conversation began in; absent, nothing says it goes on with the one before. */
  readonly conversationSince?: number | undefined;
}

/** What the launcher said of a replacement it begins. */
interface BeginningOptions extends ReplacementOptions {
  /** The program that comes goes on with the conversation, so it may take what was sent to the one before. */
  readonly keepsConversation?: boolean | undefined;
}

/** The replacement generation whose fresh target is looked up. */
interface TargetLookupOptions {
  readonly generation: number;
}

/**
 * What a replacement generation's target is now: ready, still awaited, or gone before a child named it. `generation`
 * is the one that answers: a later one than asked for when every replacement since went on with the conversation.
 */
type PipeTargetLookup =
  | { readonly kind: "waiting" }
  | { readonly kind: "gone" }
  | { readonly kind: "target"; readonly target: PipeTarget | undefined; readonly generation: number };

/**
 * What a line that did not go in waits for, when it may go in later. `launcher-busy`: another line waits in the seat's
 * slot, the program is being replaced, or was before the line went in, or the launcher handed the line back until what
 * runs before it is through.
 * `launcher-not-asking`: the launcher asks for no input, as while it reconnects, or for good once its input closed.
 */
type PipeWait = "launcher-busy" | "launcher-not-asking";

/**
 * Nothing of the line went in. With `wait` the same line may go in later; without it, it never can. `isHandedBack`:
 * the launcher gave it back while its program runs on, as while a clear typed before it waits.
 */
interface PipeNotTaken {
  readonly kind: "notTaken";
  readonly reason: string;
  readonly wait?: PipeWait;
  readonly isHandedBack?: true;
}

/** What became of a line handed to a pipe seat's launcher. */
type PipeOffer = { readonly kind: "written" } | PipeNotTaken | { readonly kind: "takenUnconfirmed" };

interface PipeLineOut {
  readonly id: string;
  readonly line: string;
  readonly isPinned?: true | undefined;
}

type PipeControlCapabilityName =
  | "desktop-set-model"
  | "pipe-set-model"
  | "desktop-set-effort"
  | "pipe-set-effort"
  | "answer-question"
  | "child-seats-changed"
  | "stop-task";

interface PipeQuestionAnnotation {
  readonly notes?: string | undefined;
}

type PipeControlCommandDraft =
  | { readonly kind: "desktopSetModel"; readonly hostSession: string; readonly model: string }
  | { readonly kind: "pipeSetModel"; readonly model: string }
  | { readonly kind: "desktopSetEffort"; readonly hostSession: string; readonly effort: string }
  | { readonly kind: "pipeSetEffort"; readonly effort: string }
  | { readonly kind: "stopTask"; readonly task: string }
  | {
      readonly kind: "answerQuestion";
      readonly toolUseId?: string | undefined;
      readonly answers?: Readonly<Record<string, string>> | undefined;
      readonly annotations?: Readonly<Record<string, PipeQuestionAnnotation>> | undefined;
      readonly deny?: true | undefined;
      readonly message?: string | undefined;
    };

type PipeControlCommandOut = PipeControlCommandDraft & { readonly id: string };

type PipeControlOutcomeErrorKind = "transport" | "uncertain" | "not-pending" | "refused";

type PipeControlOutcomeIn =
  | {
      readonly id: string;
      readonly ok: true;
      readonly via?: "desktop" | "pipe" | undefined;
      readonly note?: string | undefined;
      readonly requestId?: string | undefined;
      readonly toolUseId?: string | undefined;
      readonly behavior?: "allow" | "deny" | undefined;
    }
  | {
      readonly id: string;
      readonly ok: false;
      readonly reason: string;
      readonly errorKind?: PipeControlOutcomeErrorKind | undefined;
    };

interface PipeTakeResult {
  readonly next: PipeLineOut | undefined;
  readonly control?: PipeControlCommandOut | undefined;
  /** A seat the program started began, changed activity or ended since the launcher last heard (`childSeatsChanged`). */
  readonly childSeatsChanged?: true | undefined;
}

/**
 * A running pipe process: its token, and its session, the episode its process began in, which a registration of the
 * same process again, after a reconnect or a restart of the daemon, continues. A line is its session's by identity,
 * never by when it was sent, so no clock reading decides it.
 */
interface PipeRunning {
  readonly token: string;
  readonly session: EpisodeId;
}

/** What the daemon tells the target book of a running pipe seat when its program is replaced. */
interface PipeReplacements {
  /** The caller adopted a new process under the seat; its previous target is retired and a fresh one awaited. */
  adopted(seat: SeatName, token: string, options: EndedOptions): void;
  began(seat: SeatName, token: string, options: BeginningOptions): void;
  ended(seat: SeatName, token: string, options: EndedOptions): void;
  cleared(seat: SeatName, token: string): void;
}

interface PipeInputsDeps {
  /** An adopted launcher keeps its action ledger across daemon incarnations. */
  readonly generation: string;
  /** Aborted at the quiesce. */
  readonly quiesced: AbortSignal;
  readonly clock: Pick<Clock, "defer" | "monotonicMs" | "setTimer" | "clearTimer">;
  /** The seat's running pipe process. */
  runningOf(seat: SeatName): PipeRunning | undefined;
}

/** A launcher's ask, by the seat's token, with the line it wrote last, or could not write, and its connection's end. */
interface PipeAsk extends PipeTarget {
  readonly token: string;
  readonly written: string | undefined;
  /** A line the launcher was handed and wrote nothing of, as when the program's input closed first. */
  readonly unwritten?: string | undefined;
  /** Why it wrote nothing of `unwritten` while its program's input was open, told to the line's sender. */
  readonly unwrittenReason?: string | undefined;
  readonly capabilities?: readonly PipeControlCapabilityName[] | undefined;
  readonly controlResult?: PipeControlOutcomeIn | undefined;
  /** The uuid of a message seatd sent, which the program has just said it began. */
  readonly begunMessage?: string | undefined;
  readonly isControlReport?: true | undefined;
  /** The replacement generation the launcher's ask was created in; absent from older launchers. */
  readonly replacement?: number | undefined;
  readonly connectionLost?: AbortSignal | undefined;
}

interface PipeInputs {
  watchAsk(seat: SeatName, ready: () => void): () => void;
  /** A line sent to another session of the seat, or while none ran, or out of scope, never reaches its program. */
  offer(seat: SeatName, line: string, sent: SentLineOptions): Promise<PipeOffer>;
  /** Why a line sent to the seat cannot go in now, as `offer` would answer; undefined when it can be offered. */
  refusalOf(seat: SeatName, sent: SentLineOptions): PipeNotTaken | undefined;
  /** The session `seat`'s process runs, which a line sent to it now is sent to; undefined while none runs. */
  sessionOf(seat: SeatName): EpisodeId | undefined;
  /** Offer a control command (`desktopSetModel`, `pipeSetModel`, `desktopSetEffort`, `pipeSetEffort`, `stopTask`, `answerQuestion`) to the seat's launcher. */
  offerControl(
    seat: SeatName,
    command: PipeControlCommandDraft,
    options?: { readonly connectionLost: AbortSignal | undefined },
  ): Promise<PipeControlOutcomeIn>;
  target(seat: SeatName): PipeTarget | undefined;
  /** The current target, replacement generation, and whether a fresh target is still awaited. */
  targetSnapshot(seat: SeatName): PipeTargetSnapshot;
  /** What a replacement generation's target is now: ready, waiting, or gone before it named one. */
  targetForGeneration(seat: SeatName, generation: number): PipeTargetLookup;
  /** Whether the seat's current program awaits a fresh target after a replacement, so no line may be offered. */
  isTargetPending(seat: SeatName): boolean;
  /** Note that a process was adopted under the seat and no target may be pinned until a fresh one asks. */
  adoptedReplacing(seat: SeatName, token: string, options: EndedOptions): void;
  /** Note that the program is being replaced and no target may be pinned until a fresh one asks. */
  beganReplacing(seat: SeatName, token: string, options: BeginningOptions): void;
  /** Note the replacement's new pid report, with the replacement generation it carries. */
  endedReplacing(seat: SeatName, token: string, options: EndedOptions): void;
  /** Note that an unfinished replacement ended without a new program, restoring the last fresh target. */
  clearedReplacing(seat: SeatName, token: string): void;
  /** Acknowledge the last line and ask for the next line (kept for line-only callers). */
  take(seat: SeatName, ask: PipeAsk): Promise<Result<PipeLineOut | undefined, string>>;
  /** Acknowledge the last line or control outcome and ask for the next line or control command. */
  takeInput(seat: SeatName, ask: PipeAsk): Promise<Result<PipeTakeResult, string>>;
  /** Why the seat's launcher is demonstrably not asking for input, if it is not. */
  launcherRefusal(
    seat: SeatName,
  ): { readonly reason: string; readonly failureKind: "launcher-not-asking" } | undefined;
  /** Whether a live launcher for `seat`'s current process is actively asking for relayed input lines. */
  isReady(seat: SeatName): boolean;
  /**
   * Waits until the seat's launcher asks for input, if it is not asking now: a launcher says what it can do only on an
   * ask, so what `hasCapability` answers before one is not known yet. The caller, owner or daemon can end the wait.
   */
  untilAsking(seat: SeatName, connectionLost?: AbortSignal): Promise<boolean>;
  /** Aborted at the quiesce, once no caller may wait for a launcher any more. */
  readonly quiesced: AbortSignal;
  /** True until the first input poll by this process, never after a previously active launcher goes stale. */
  isStarting(seat: SeatName): boolean;
  /**
   * Whether `seat`'s launcher is there for its current process: it holds an ask open under the process's token, or had
   * one answered moments ago and is asking again. A lost connection ends it at once.
   */
  isLauncherPresent(seat: SeatName): boolean;
  /** Whether `seat`'s live launcher is ready and advertises `capability`. */
  hasCapability(seat: SeatName, capability: PipeControlCapabilityName): boolean;
  /** Whether the launcher said `seat`'s program began the message seatd sent under `uuid`. */
  hasBegun(seat: SeatName, uuid: string): boolean;
  /** Settle any pending lines or control commands when a pipe seat's process ends. */
  onSeatEnded(seat: SeatName, token: string): void;
  /** A seat `seat`'s program started began, changed activity or ended: its launcher hears so on its ask, if it asked to. */
  childSeatsChanged(seat: SeatName): void;
}

interface SentLineOptions {
  /** A direct submit may be withdrawn until its launcher takes the line. */
  readonly signal?: AbortSignal | undefined;
  /** The session the line was sent to, as `sessionOf` answered when the daemon took it; undefined if none ran. */
  readonly session: EpisodeId | undefined;
  readonly target?: PipeTarget | undefined;
}

export type {
  BeginningOptions,
  EndedOptions,
  PipeAsk,
  PipeControlCapabilityName,
  PipeControlCommandDraft,
  PipeControlCommandOut,
  PipeControlOutcomeErrorKind,
  PipeControlOutcomeIn,
  PipeInputs,
  PipeInputsDeps,
  PipeLineOut,
  PipeNotTaken,
  PipeOffer,
  PipeReplacements,
  PipeRunning,
  PipeTakeResult,
  PipeTargetLookup,
  PipeTargetSnapshot,
  SentLineOptions,
  TargetLookupOptions,
};
