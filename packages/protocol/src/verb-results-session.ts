import type { JsonValue } from "./json-value.types.ts";
import { ok, type ParseResult } from "./protocol-result.ts";
import { objectOf, requireNumber, requireString } from "./result-field-readers.ts";

/** The live seat a token `identify` was asked about names. */
export interface IdentifyResult {
  readonly seat: string;
}

export interface AttachTokenMintResult {
  readonly token: string;
  readonly principal: string;
  readonly seat: string;
  readonly mintId: string;
  readonly expiresAtMs: number;
}

export function readIdentifyResult(result: JsonValue): ParseResult<IdentifyResult> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  const seat = requireString(shape.value, "seat");
  if (!seat.ok) {
    return seat;
  }
  return ok({ seat: seat.value });
}

export function readAttachTokenMintResult(result: JsonValue): ParseResult<AttachTokenMintResult> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  const token = requireString(shape.value, "token");
  if (!token.ok) {
    return token;
  }
  const principal = requireString(shape.value, "principal");
  if (!principal.ok) {
    return principal;
  }
  const seat = requireString(shape.value, "seat");
  if (!seat.ok) {
    return seat;
  }
  const mintId = requireString(shape.value, "mintId");
  if (!mintId.ok) {
    return mintId;
  }
  const expiresAtMs = requireNumber(shape.value, "expiresAtMs");
  if (!expiresAtMs.ok) {
    return expiresAtMs;
  }
  return ok({
    token: token.value,
    principal: principal.value,
    seat: seat.value,
    mintId: mintId.value,
    expiresAtMs: expiresAtMs.value,
  });
}
