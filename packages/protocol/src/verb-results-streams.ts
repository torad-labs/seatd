import { type BuildIdentity, readBuildIdentity } from "./build-identity.ts";
import { isWriteEncoding, type WriteEncoding } from "./capabilities.ts";
import { isJsonObjectValue } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import type { AttachAck, HelloMessage, SubscribeAck, ViewportAck } from "./messages.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { PROTOCOL_VERSION_1 } from "./protocol-version.ts";
import { numberOrUndefined, objectOf, requireNumber, requireString } from "./result-field-readers.ts";

function writeEncodingsOf(result: JsonObject): readonly WriteEncoding[] {
  const value = result.writeEnc;
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((encoding): encoding is WriteEncoding => isWriteEncoding(encoding));
}

/** The holder's build a hello names: null when it says the holder named none, undefined when it says nothing. */
function holderBuildOf(result: JsonObject): BuildIdentity | null | undefined {
  if (result.holderBuild === null) {
    return null;
  }
  return readBuildIdentity(result.holderBuild);
}

function readViewportAck(viewport: JsonValue): ParseResult<ViewportAck> {
  const shape = objectOf(viewport);
  if (!shape.ok) {
    return shape;
  }
  const cols = requireNumber(shape.value, "cols");
  if (!cols.ok) {
    return cols;
  }
  const rows = requireNumber(shape.value, "rows");
  if (!rows.ok) {
    return rows;
  }
  return ok({
    cols: cols.value,
    rows: rows.value,
    canonicalCols: numberOrUndefined(shape.value, "canonicalCols") ?? cols.value,
    canonicalRows: numberOrUndefined(shape.value, "canonicalRows") ?? rows.value,
  });
}

/**
 * The hello, which is the reply to the token frame rather than to a verb. Its capability list is
 * passed through whole, so a capability this build has never heard of still reaches the caller.
 */
export function readHelloResult(result: JsonValue): ParseResult<HelloMessage> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  if (shape.value.authenticated !== true) {
    return malformed("the hello does not confirm authentication");
  }
  const protocolVersion = requireNumber(shape.value, "protocolVersion");
  if (!protocolVersion.ok) {
    return protocolVersion;
  }
  if (protocolVersion.value !== PROTOCOL_VERSION_1) {
    return malformed(`unsupported protocol version: ${protocolVersion.value}`);
  }
  const advertised = shape.value.capabilities;
  let capabilities: string[] = [];
  if (Array.isArray(advertised)) {
    capabilities = advertised.filter((capability): capability is string => typeof capability === "string");
  }
  return ok({
    isAuthenticated: true,
    protocolVersion: PROTOCOL_VERSION_1,
    capabilities,
    writeEncodings: writeEncodingsOf(shape.value),
    build: readBuildIdentity(shape.value.build),
    holderBuild: holderBuildOf(shape.value),
  });
}

/**
 * The protocol version a hello `readHelloResult` refused names, when the reply is seatd's hello in every other way:
 * an object that confirms authentication and names a version this build does not speak. Undefined for a reply of
 * any other shape, which is not seatd's hello at all.
 */
export function otherHelloVersion(result: JsonValue): number | undefined {
  if (!isJsonObjectValue(result) || result.authenticated !== true) {
    return undefined;
  }
  const version = result.protocolVersion;
  if (typeof version !== "number" || version === PROTOCOL_VERSION_1) {
    return undefined;
  }
  return version;
}

export function readAttachAck(result: JsonValue): ParseResult<AttachAck> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  if (shape.value.attached !== true) {
    return malformed("reply has no attached");
  }
  const seat = requireString(shape.value, "seat");
  if (!seat.ok) {
    return seat;
  }
  const writeEncodings = writeEncodingsOf(shape.value);
  const { viewport } = shape.value;
  if (viewport === undefined || viewport === null) {
    return ok({ isAttached: true, seat: seat.value, writeEncodings });
  }
  const ack = readViewportAck(viewport);
  if (!ack.ok) {
    return ack;
  }
  return ok({ isAttached: true, seat: seat.value, writeEncodings, viewport: ack.value });
}

export function readSubscribeAck(result: JsonValue): ParseResult<SubscribeAck> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  if (shape.value.subscribed !== true) {
    return malformed("reply has no subscribed");
  }
  const seat = requireString(shape.value, "seat");
  if (!seat.ok) {
    return seat;
  }
  return ok({ isSubscribed: true, seat: seat.value });
}
