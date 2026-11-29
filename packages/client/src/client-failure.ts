import type { ErrorCode } from "@seatd/protocol/error-codes";
import type { OrUnknown } from "@seatd/protocol/result-field-readers";

/**
 * Why a call did not return a result. A refusal is the daemon answering; the other three are the
 * connection or the protocol failing, and they end the client.
 */
export type ClientFailure =
  /**
   * The daemon replied `ok:false`. Its reason is passed through untouched, and so is its code when this build
   * knows it. A code it does not know reads as `"unknown"`, since a newer daemon may add one, and the refusal
   * does not end the client. One refusal is the client's own: a request too large for one frame never leaves,
   * and is refused `MALFORMED`, as the daemon would answer a frame it cannot take.
   */
  | { readonly kind: "refused"; readonly error: OrUnknown<ErrorCode>; readonly reason: string }
  /** The socket could not be opened, could not be written to, went away, or the daemon stopped answering. */
  | { readonly kind: "transport"; readonly reason: string }
  /** A frame arrived that this build cannot read. The connection is no longer trustworthy. */
  | { readonly kind: "protocol"; readonly reason: string }
  /** The caller closed the client, or it was closed under them. */
  | { readonly kind: "closed"; readonly reason: string };

export function refusedFailure(error: OrUnknown<ErrorCode>, reason: string): ClientFailure {
  return { kind: "refused", error, reason };
}

export function transportFailure(reason: string): ClientFailure {
  return { kind: "transport", reason };
}

export function protocolFailure(reason: string): ClientFailure {
  return { kind: "protocol", reason };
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
