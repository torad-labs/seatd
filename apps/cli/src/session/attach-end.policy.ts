import type { ClientFailure } from "@seatd/client/client-failure";

const CLOSED_IO_CODES: ReadonlySet<string> = new Set([
  "EBADF",
  "ENOTTY",
  "EIO",
  "EPIPE",
  "ENXIO",
  "ENODEV",
  "ECONNRESET",
  "ERR_STREAM_DESTROYED",
  "ERR_SOCKET_CLOSED",
]);
const CLOSED_IO_PREFIX = /^(?:EPIPE|EIO|EBADF|ENOTTY|ENXIO|ENODEV|ECONNRESET)\b/u;

/**
 * Why an attach ended. Every way out names itself on the way out, because otherwise a deliberate detach,
 * a dead seat and a broken connection look the same: the shell prompt comes back and nothing says why
 * (`attach/Cli.kt:552-569`, the legacy's TMUX-P2-TEARDOWN-CAUSE).
 */
export type AttachEnd =
  /** The operator left, by the detach chord or a signal. The seat keeps running. */
  | { readonly cause: "detached" }
  /** The seat itself is gone. */
  | { readonly cause: "seat-exited" }
  /** This attach's own connection or terminal failed, and the seat's fate is unknown. */
  | { readonly cause: "lost"; readonly detail: string }
  /**
   * The daemon went away under this attach: its socket closed or stopped answering. The seat runs on in
   * the terminal holder, so the attach reconnects to it instead of ending (`attach-reconnect.service.ts`).
   */
  | { readonly cause: "disconnected"; readonly detail: string }
  /** The daemon came back without the seat: there is nothing left to reconnect to. */
  | { readonly cause: "seat-gone" };

export const DETACHED: AttachEnd = Object.freeze({ cause: "detached" });
export const SEAT_EXITED: AttachEnd = Object.freeze({ cause: "seat-exited" });
export const SEAT_GONE: AttachEnd = Object.freeze({ cause: "seat-gone" });

export function attachLost(detail: string): AttachEnd {
  return { cause: "lost", detail };
}

/**
 * How a connection that failed under the session ends it. A transport failure is the daemon going away,
 * as a restart or a crash does, and the attach reconnects; any other failure is a lost attach.
 */
export function connectionEnd(failure: ClientFailure | undefined, detail: string): AttachEnd {
  if (failure?.kind === "transport") {
    return { cause: "disconnected", detail };
  }
  return attachLost(detail);
}

/** How a connection that closed under the session ends it, the failure's own message its detail. */
export function connectionClosed(failure: ClientFailure | undefined): AttachEnd {
  return connectionEnd(failure, failure?.reason ?? "connection closed");
}

/** A lost attach's detail when the daemon ended the stream without the seat exiting. */
export const STREAM_ENDED_BY_DAEMON = "the daemon ended this attach stream; the seat did not exit";

/** An error's message, for a lost attach's detail. */
export function detailOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

/** True when `error` is a closed or unavailable terminal/socket I/O failure. */
export function isClosedIoError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    return CLOSED_IO_CODES.has(error.code);
  }
  return error instanceof Error && CLOSED_IO_PREFIX.test(error.message);
}

/**
 * The one line printed once the terminal is back, in tmux's voice (`attach/Cli.kt:829-837`). A detach
 * and an exited seat are normal endings. Only a lost attach carries a reason, because it alone is a
 * failure the person has to act on. A disconnect reaches here only when the session's caller does not
 * reconnect, and reads as the lost attach it then is.
 */
export function teardownLine(seat: string, end: AttachEnd): string {
  switch (end.cause) {
    case "detached":
      return `[detached (from seat ${seat})]`;
    case "seat-exited":
      return `[seat ${seat} exited]`;
    case "lost":
    case "disconnected":
      return `[attach lost: ${end.detail}]`;
    case "seat-gone":
      return `[seat ${seat} no longer exists: the daemon came back without it]`;
    default: {
      const unreachable: never = end;
      throw new Error(`an attach ended for a cause this build does not know: ${JSON.stringify(unreachable)}`);
    }
  }
}
