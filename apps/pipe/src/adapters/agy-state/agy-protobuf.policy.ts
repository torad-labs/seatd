/*
 * The protobuf wire format, as far as `agy`'s own records need it: a message's fields, and a field written anew.
 */

interface WireField {
  readonly field: number;
  readonly wire: number;
  /** Where the field's tag starts and its whole encoding ends. */
  readonly start: number;
  readonly end: number;
  /** Where a length-delimited field's value starts; its value ends at `end`. */
  readonly valueStart: number;
}

const WIRE_VARINT = 0;
const WIRE_FIXED64 = 1;
const WIRE_BYTES = 2;
const WIRE_FIXED32 = 5;
const FIXED64_BYTES = 8;
const FIXED32_BYTES = 4;
const VARINT_MAX_BYTES = 10;
const SEVEN_BITS = 0x80;
const TAG_SHIFT = 8;
const decoder = new TextDecoder();
const REPLACEMENT = "\uFFFD";

function readVarint(
  bytes: Uint8Array,
  at: number,
): { readonly value: number; readonly next: number } | undefined {
  let value = 0;
  let scale = 1;
  for (let index = at; index < bytes.length && index < at + VARINT_MAX_BYTES; index += 1) {
    const byte = bytes[index] ?? 0;
    value += (byte % SEVEN_BITS) * scale;
    if (byte < SEVEN_BITS) {
      return { value, next: index + 1 };
    }
    scale *= SEVEN_BITS;
  }
  return undefined;
}

function encodeVarint(value: number): number[] {
  const out: number[] = [];
  let rest = value;
  while (rest >= SEVEN_BITS) {
    out.push((rest % SEVEN_BITS) + SEVEN_BITS);
    rest = Math.floor(rest / SEVEN_BITS);
  }
  out.push(rest);
  return out;
}

function valueEndOf(bytes: Uint8Array, wire: number, at: number): { start: number; end: number } | undefined {
  if (wire === WIRE_VARINT) {
    const read = readVarint(bytes, at);
    return read && { start: at, end: read.next };
  }
  if (wire === WIRE_FIXED64 || wire === WIRE_FIXED32) {
    let end = at + FIXED32_BYTES;
    if (wire === WIRE_FIXED64) {
      end = at + FIXED64_BYTES;
    }
    if (end > bytes.length) {
      return undefined;
    }
    return { start: at, end };
  }
  if (wire === WIRE_BYTES) {
    const length = readVarint(bytes, at);
    if (length === undefined || length.next + length.value > bytes.length) {
      return undefined;
    }
    return { start: length.next, end: length.next + length.value };
  }
  return undefined;
}

/** The fields of a whole protobuf message, or none when the bytes are not one. */
function fieldsOf(bytes: Uint8Array): readonly WireField[] | undefined {
  const fields: WireField[] = [];
  let at = 0;
  while (at < bytes.length) {
    const tag = readVarint(bytes, at);
    if (tag === undefined || tag.value < TAG_SHIFT) {
      return undefined;
    }
    const wire = tag.value % TAG_SHIFT;
    const value = valueEndOf(bytes, wire, tag.next);
    if (value === undefined) {
      return undefined;
    }
    fields.push({
      field: Math.floor(tag.value / TAG_SHIFT),
      wire,
      start: at,
      end: value.end,
      valueStart: value.start,
    });
    at = value.end;
  }
  return fields;
}

function fieldValueOf(bytes: Uint8Array, field: WireField): Uint8Array {
  return bytes.subarray(field.valueStart, field.end);
}

/** The bytes as UTF-8 text; none when they are not, which no name or URL `agy` stored is. */
function textOf(bytes: Uint8Array): string | undefined {
  const text = decoder.decode(bytes);
  if (text.includes(REPLACEMENT)) {
    return undefined;
  }
  return text;
}

function concat(parts: Uint8Array[]): Uint8Array {
  return new Uint8Array(Bun.concatArrayBuffers(parts));
}

/** A length-delimited field written whole: its tag as it was, then the new value's length and the value. */
function rewrittenField(bytes: Uint8Array, field: WireField, value: Uint8Array): Uint8Array {
  const tagEnd = readVarint(bytes, field.start)?.next ?? field.start;
  return concat([bytes.subarray(field.start, tagEnd), Uint8Array.from(encodeVarint(value.length)), value]);
}

/** The text at a place in a message, named by the field number of each message on the way; the last one written there. */
function textAt(message: Uint8Array, path: readonly number[]): string | undefined {
  let bytes = message;
  for (const number of path) {
    const field = fieldsOf(bytes)?.findLast((one) => one.field === number && one.wire === WIRE_BYTES);
    if (field === undefined) {
      return undefined;
    }
    bytes = fieldValueOf(bytes, field);
  }
  return textOf(bytes);
}

export { concat, fieldsOf, fieldValueOf, rewrittenField, textAt, textOf, WIRE_BYTES };
