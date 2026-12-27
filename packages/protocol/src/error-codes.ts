/** The legacy's five error codes, plus later protocol-1 additions appended without moving them. */
export const ERROR_CODE = {
  malformed: "MALFORMED",
  principalDenied: "PRINCIPAL_DENIED",
  unknownSeat: "UNKNOWN_SEAT",
  spawnFailed: "SPAWN_FAILED",
  backendDenied: "BACKEND_DENIED",
  declarationExists: "DECLARATION_EXISTS",
} as const;

export type ErrorCode = (typeof ERROR_CODE)[keyof typeof ERROR_CODE];

/** The error codes as a frozen list: the legacy's order, then protocol-1 additions. */
export const ERROR_CODES: readonly ErrorCode[] = Object.freeze([
  ERROR_CODE.malformed,
  ERROR_CODE.principalDenied,
  ERROR_CODE.unknownSeat,
  ERROR_CODE.spawnFailed,
  ERROR_CODE.backendDenied,
  ERROR_CODE.declarationExists,
]);

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === "string" && ERROR_CODES.some((code) => code === value);
}

/**
 * The refusal reasons a client acts on, since their codes are shared with refusals that mean something else.
 * `quiesced` is every verb a quiesced daemon refuses (`server/Dispatch.kt:60`), and `invalidToken` a token no
 * running daemon has issued (`server/SocketServer.kt:1518`), which a stale host token is while the next daemon
 * starts. Both pass once the next daemon serves, so a stop waits them out (docs/cli-reference.md section 7).
 * `spawnAdmissionClosed` is a launch a stopping daemon refuses, which passes the same way. `idleTimeout` is what the
 * daemon says before it closes a connection nothing came over for too long; a verb sent just then hears it as its
 * answer, was never run, and may be asked again on a new connection. `seatKilled` is in the reason a pipe seat's
 * program is refused by once the seat was killed: its launcher ends rather than start another. `stoppedWhileWaiting` is
 * in the reason a launch is refused by when a stop came while it waited for the seat before it: its launcher starts
 * nothing, with a seat or without.
 */
export const REFUSAL_REASON = {
  quiesced: "server is quiesced — not accepting new frames",
  invalidToken: "invalid or missing token",
  spawnAdmissionClosed: "spawn admission is closed",
  idleTimeout: "authenticated idle timeout",
  seatKilled: "the seat was killed",
  stoppedWhileWaiting: "was stopped while this start waited for the seat before it to end",
} as const;
