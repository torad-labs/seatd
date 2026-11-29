import type { ErrorCode } from "./error-codes.ts";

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
