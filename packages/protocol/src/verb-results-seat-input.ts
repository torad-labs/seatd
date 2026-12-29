import type { JsonValue } from "./json-value.types.ts";
import { ok, type ParseResult } from "./protocol-result.ts";
import { booleanOrUndefined, objectOf, requireNumber, requireString } from "./result-field-readers.ts";

/** A verb that reports only success replies with an empty result object. */
export type EmptyResult = Readonly<Record<never, never>>;

export interface SubmitResult {
  readonly isSubmitted: boolean;
  readonly attempts: number;
  readonly screenHash: string;
}

/** `{frame,hash}`, or `{unchanged,hash}` when the caller's hash still matches (`server/Dispatch.kt:1010-1013`). */
export type ReadScreenResult =
  | { readonly frame: string; readonly hash: string }
  | { readonly isUnchanged: true; readonly hash: string };

/** `{}` for a canonical resize, and the echoed grid for a viewport one (`server/Dispatch.kt:1115,1118`). */
export type ResizeResult =
  | EmptyResult
  | { readonly isViewport: true; readonly cols: number; readonly rows: number };

export interface KillResult {
  readonly isKilled: boolean;
  readonly isProcessGone?: boolean | undefined;
}

/** `write`, `signal`, and a canonical `resize` all reply with an empty object. */
export function readEmptyResult(): ParseResult<EmptyResult> {
  return ok({});
}

export function readSubmitResult(result: JsonValue): ParseResult<SubmitResult> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  const attempts = requireNumber(shape.value, "attempts");
  if (!attempts.ok) {
    return attempts;
  }
  const screenHash = requireString(shape.value, "screenHash");
  if (!screenHash.ok) {
    return screenHash;
  }
  return ok({
    isSubmitted: booleanOrUndefined(shape.value, "submitted") ?? false,
    attempts: attempts.value,
    screenHash: screenHash.value,
  });
}

export function readReadScreenResult(result: JsonValue): ParseResult<ReadScreenResult> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  const hash = requireString(shape.value, "hash");
  if (!hash.ok) {
    return hash;
  }
  if (shape.value.unchanged === true) {
    return ok({ isUnchanged: true, hash: hash.value });
  }
  const frame = requireString(shape.value, "frame");
  if (!frame.ok) {
    return frame;
  }
  return ok({ frame: frame.value, hash: hash.value });
}

export function readResizeResult(result: JsonValue): ParseResult<ResizeResult> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  if (shape.value.viewport !== true) {
    return ok({});
  }
  const cols = requireNumber(shape.value, "cols");
  if (!cols.ok) {
    return cols;
  }
  const rows = requireNumber(shape.value, "rows");
  if (!rows.ok) {
    return rows;
  }
  return ok({ isViewport: true, cols: cols.value, rows: rows.value });
}

export function readKillResult(result: JsonValue): ParseResult<KillResult> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  const isProcessGone = booleanOrUndefined(shape.value, "processGone");
  return ok({
    isKilled: booleanOrUndefined(shape.value, "killed") ?? false,
    ...(isProcessGone === true && { isProcessGone: true }),
  });
}
