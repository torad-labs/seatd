import type { ErrorCode } from "@seatd/protocol/error-codes";
import type { OrUnknown } from "@seatd/protocol/result-field-readers";
import type { SeatEnd } from "@seatd/protocol/seat-end";

/**
 * Why a call did not return a result. A refusal is the daemon answering; the other three are the
 * connection or protocol failing. A dedicated wait's failure ends that wait alone.
 */
export type ClientFailure =
  /**
   * The daemon replied `ok:false`. Its reason is passed through untouched, and so is its code when this build
   * knows it. A code it does not know reads as `"unknown"`, since a newer daemon may add one, and the refusal
   * does not end the client. One refusal is the client's own: a request too large for one frame never leaves,
   * and is refused `MALFORMED`, as the daemon would answer a frame it cannot take. `ended` is how the seat the refusal
   * names last ended, when the daemon sent it: a refusal of a seat that has been forgotten says so in words in `reason`,
   * and here as fields.
   */
  | {
      readonly kind: "refused";
      readonly error: OrUnknown<ErrorCode>;
      readonly reason: string;
      readonly ended?: SeatEnd;
    }
  /** The socket could not be opened, could not be written to, went away, or the daemon stopped answering. */
  | { readonly kind: "transport"; readonly reason: string }
  /**
   * A frame arrived that this build cannot read. The connection is no longer trustworthy. A hello this build cannot
   * read says how it differs from seatd's, so a caller can tell another program from another seatd release.
   */
  | { readonly kind: "protocol"; readonly reason: string; readonly hello?: HelloMismatch }
  /** The caller closed the client, or it was closed under them. */
  | { readonly kind: "closed"; readonly reason: string };

/**
 * How a hello differs from this build's: not seatd's hello at all, or seatd's naming another protocol version.
 */
export type HelloMismatch =
  | { readonly kind: "notSeatd" }
  | { readonly kind: "otherVersion"; readonly protocolVersion: number };

/** What a refusal may carry beyond its code and reason. */
export interface RefusedFailureOptions {
  /** How the seat the refusal names last ended, when the daemon sent it. */
  readonly ended?: SeatEnd | undefined;
}

export function refusedFailure(
  error: OrUnknown<ErrorCode>,
  reason: string,
  options: RefusedFailureOptions = {},
): ClientFailure {
  if (options.ended === undefined) {
    return { kind: "refused", error, reason };
  }
  return { kind: "refused", error, reason, ended: options.ended };
}

export function transportFailure(reason: string): ClientFailure {
  return { kind: "transport", reason };
}

export function protocolFailure(reason: string): ClientFailure {
  return { kind: "protocol", reason };
}

/** A hello this build cannot read, and how it differs from seatd's. */
export function helloFailure(reason: string, hello: HelloMismatch): ClientFailure {
  return { kind: "protocol", reason, hello };
}

export function closedFailure(reason: string): ClientFailure {
  return { kind: "closed", reason };
}

/** What went wrong, in one line, for a log or a thrown error at the caller's own boundary. */
export function describeFailure(failure: ClientFailure): string {
  if (failure.kind === "refused") {
    return `${failure.error}: ${failure.reason}`;
  }
  return `${failure.kind}: ${failure.reason}`;
}
