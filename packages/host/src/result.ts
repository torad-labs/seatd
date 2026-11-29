/*
 * The package's own result, the same shape as the daemon kernel's and the protocol's, so the three interchange: the
 * package imports no app's kernel (.dev/plans/macos-support, milestone 05).
 */

/** A success. `ok` is the discriminant. */
export interface Ok<T> {
  readonly ok: true;
  readonly value: T;
}

/** An expected failure, as a value. */
export interface Err<E> {
  readonly ok: false;
  readonly error: E;
}

export type Result<T, E> = Ok<T> | Err<E>;

export function ok(): Ok<void>;
export function ok<T>(value: T): Ok<T>;
export function ok<T>(value?: T): Ok<T | undefined> {
  return { ok: true, value };
}

export function err<E>(error: E): Err<E> {
  return { ok: false, error };
}
