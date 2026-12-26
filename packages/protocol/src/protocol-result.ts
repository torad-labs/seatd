import type { ErrorCode } from "./error-codes.ts";
import type { RealmRefusal } from "./realm-access.types.ts";
import type { SeatEnd } from "./seat-end.ts";

/** A success. `ok` is the discriminant. The same shape as the daemon kernel's Result, so the two interchange. */
export interface Ok<T> {
  readonly ok: true;
  readonly value: T;
}

/** An expected failure, as a value. Bad input never throws in this package. */
export interface Err<E> {
  readonly ok: false;
  readonly error: E;
}

export type Result<T, E> = Ok<T> | Err<E>;

/** A failure that has a wire code and a reason, ready for an `ok:false` reply. */
export interface WireFailure {
  readonly code: ErrorCode;
  readonly reason: string;
  /** How the seat the refusal names last ended, when the daemon recorded it: sent as optional fields beside `reason`. */
  readonly ended?: SeatEnd | undefined;
  /** Structured K2 realm refusal detail when a scoped realm boundary rejected the request. */
  readonly realmRefusal?: RealmRefusal | undefined;
}

export type ParseResult<T> = Result<T, WireFailure>;

export function ok<T>(value: T): Ok<T> {
  return { ok: true, value };
}

export function err<E>(error: E): Err<E> {
  return { ok: false, error };
}

/** The common failure: bad JSON, a failed guard rule, a missing or invalid argument. */
export function malformed(reason: string): Err<WireFailure> {
  return err({ code: "MALFORMED", reason });
}
