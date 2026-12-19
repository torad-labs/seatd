import type { Clock } from "#kernel/clock.port.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import type { PipeTarget } from "#kernel/pipe-target.ts";
import type { Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";

/** What became of a line handed to a pipe seat's launcher. */
type PipeOffer =
  | { readonly kind: "written" }
  /**
   * Nothing of the line went in. `isHandedBack`: the launcher gave it back while its program runs on, as while a clear
   * typed before it waits, so the same line can go in once it is through. `failureKind`: names a refusal after which
   * nothing was handed over because the launcher was not asking for input (`launcher-not-asking`).
   */
  | {
      readonly kind: "notTaken";
      readonly reason: string;
      readonly isHandedBack?: true;
      readonly failureKind?: "launcher-not-asking";
    }
  | { readonly kind: "takenUnconfirmed" };

interface PipeLineOut {
  readonly id: string;
  readonly line: string;
  readonly isPinned?: true | undefined;
}

type PipeControlCapabilityName = "desktop-set-model" | "pipe-set-model" | "answer-question";

interface PipeQuestionAnnotation {
  readonly notes?: string | undefined;
}

type PipeControlCommandDraft =
  | { readonly kind: "desktopSetModel"; readonly hostSession: string; readonly model: string }
  | { readonly kind: "pipeSetModel"; readonly model: string }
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
}

/**
 * A running pipe process: its token, and its session, the episode its process began in, which a registration of the
 * same process again, after a reconnect or a restart of the daemon, continues. A line is its session's by identity,
 * never by when it was sent, so no clock reading decides it.
 */
interface PipeRunning {
  readonly token: string;
  readonly session: EpisodeId;
  /** A replacement of the program is under way, so no ask names a target that can still be pinned to. */
  readonly isReplacing?: boolean | undefined;
}

interface PipeInputsDeps {
  readonly clock: Pick<Clock, "now" | "monotonicMs" | "setTimer" | "clearTimer">;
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
  readonly isControlReport?: true | undefined;
  readonly connectionLost?: AbortSignal | undefined;
}

interface PipeInputs {
  /** A line sent to another session of the seat, or while none ran, or out of scope, never reaches its program. */
  offer(seat: SeatName, line: string, sent: SentLineOptions): Promise<PipeOffer>;
  /** The session `seat`'s process runs, which a line sent to it now is sent to; undefined while none runs. */
  sessionOf(seat: SeatName): EpisodeId | undefined;
  /** Offer a control command (`desktopSetModel`, `pipeSetModel`, `answerQuestion`) to `seat`'s launcher. */
  offerControl(seat: SeatName, command: PipeControlCommandDraft): Promise<PipeControlOutcomeIn>;
  target(seat: SeatName): PipeTarget | undefined;
  /** The program is being replaced: no line already sent for it can still be pinned to it. */
  forgetTarget(seat: SeatName, token: string): void;
  /** Acknowledge the last line and ask for the next line (kept for line-only callers). */
  take(seat: SeatName, ask: PipeAsk): Promise<Result<PipeLineOut | undefined, string>>;
  /** Acknowledge the last line or control outcome and ask for the next line or control command. */
  takeInput(seat: SeatName, ask: PipeAsk): Promise<Result<PipeTakeResult, string>>;
  /** Whether a live launcher for `seat`'s current process is actively asking for relayed input lines. */
  isReady(seat: SeatName): boolean;
  /** True until the first input poll by this process, never after a previously active launcher goes stale. */
  isStarting(seat: SeatName): boolean;
  /**
   * Whether `seat`'s launcher is there for its current process: it holds an ask open under the process's token, or had
   * one answered moments ago and is asking again. A lost connection ends it at once.
   */
  isLauncherPresent(seat: SeatName): boolean;
  /** Whether `seat`'s live launcher is ready and advertises `capability`. */
  hasCapability(seat: SeatName, capability: PipeControlCapabilityName): boolean;
  /** Settle any pending lines or control commands when a pipe seat's process ends. */
  onSeatEnded(seat: SeatName, token: string): void;
}

interface SentLineOptions {
  /** The session the line was sent to, as `sessionOf` answered when the daemon took it; undefined if none ran. */
  readonly session: EpisodeId | undefined;
  readonly target?: PipeTarget | undefined;
}

export type {
  PipeAsk,
  PipeControlCapabilityName,
  PipeControlCommandDraft,
  PipeControlCommandOut,
  PipeControlOutcomeErrorKind,
  PipeControlOutcomeIn,
  PipeInputs,
  PipeInputsDeps,
  PipeLineOut,
  PipeOffer,
  PipeTakeResult,
  SentLineOptions,
};
