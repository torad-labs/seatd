import type { Clock } from "#kernel/clock.port.ts";
import type { PipeTarget } from "#kernel/pipe-target.ts";
import type { Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";

/** What became of a line handed to a pipe seat's launcher. */
type PipeOffer =
  | { readonly kind: "written" }
  /**
   * Nothing of the line went in. `isHandedBack`: the launcher gave it back while its program runs on, as while a clear
   * typed before it waits, so the same line can go in once it is through.
   */
  | { readonly kind: "notTaken"; readonly reason: string; readonly isHandedBack?: true }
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

interface PipeInputsDeps {
  readonly clock: Pick<Clock, "now" | "monotonicMs" | "setTimer" | "clearTimer">;
  /** The seat's running pipe process: its token and when its caller reported it started. */
  runningOf(seat: SeatName): { readonly token: string; readonly startedAt: number } | undefined;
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
  /** A pre-launch or out-of-scope line never reaches this program. */
  offer(seat: SeatName, line: string, sent: SentLineOptions): Promise<PipeOffer>;
  /** Offer a control command (`desktopSetModel`, `pipeSetModel`, `answerQuestion`) to `seat`'s launcher. */
  offerControl(seat: SeatName, command: PipeControlCommandDraft): Promise<PipeControlOutcomeIn>;
  target(seat: SeatName): PipeTarget | undefined;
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
  readonly at: number;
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
