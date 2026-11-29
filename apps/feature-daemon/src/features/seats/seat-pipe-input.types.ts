import type { Clock } from "#kernel/clock.port.ts";
import type { PipeTarget } from "#kernel/pipe-target.ts";
import type { Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";

/** What became of a line handed to a pipe seat's launcher. */
type PipeOffer =
  | { readonly kind: "written" }
  | { readonly kind: "notTaken"; readonly reason: string }
  | { readonly kind: "takenUnconfirmed" };

interface PipeLineOut {
  readonly id: string;
  readonly line: string;
  readonly isPinned?: true | undefined;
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
  readonly connectionLost?: AbortSignal | undefined;
}

interface PipeInputs {
  /** A pre-launch or out-of-scope line never reaches this program. */
  offer(seat: SeatName, line: string, sent: SentLineOptions): Promise<PipeOffer>;
  target(seat: SeatName): PipeTarget | undefined;
  /** Acknowledge the last line and ask for the next, withdrawing that ask when its connection closes. */
  take(seat: SeatName, ask: PipeAsk): Promise<Result<PipeLineOut | undefined, string>>;
  /** Whether a live launcher for `seat`'s current process is actively asking for relayed input lines. */
  isReady(seat: SeatName): boolean;
}

interface SentLineOptions {
  readonly at: number;
  readonly target?: PipeTarget | undefined;
}

export type { PipeAsk, PipeInputs, PipeInputsDeps, PipeLineOut, PipeOffer, SentLineOptions };
