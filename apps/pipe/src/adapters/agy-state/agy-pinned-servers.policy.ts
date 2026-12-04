/*
 * Takes a launcher's loopback bridge servers out of a conversation `agy` keeps them pinned in.
 *
 * `agy` keeps the MCP servers a conversation was handed over ACP in the conversation's own metadata
 * (`trajectory_metadata_blob`, one `McpServerSpec` list at two places), for the conversation's whole life. It
 * declares each of their tools to the model up front (`force_all_tools_eager`), holding them to the tool budget that
 * drops most of Desktop's, and it prefers them over the MCP folder's servers of the same name. Builds up to v0.1.0
 * handed Desktop's servers over ACP, at the creating launcher's bridge, whose port and bearer died with it; since the
 * folder replaced them, every resume names none, so such a conversation calls a dead port. Without those entries the
 * same conversation resumes with the folder's servers in their place, lazily and at the live address, with its own
 * history intact (measured with agy 1.5.23, December 2026, on copies of real conversations).
 *
 * Only an entry the bridge served is taken out: its URL is `http://127.0.0.1:<port>/mcp/<name>` and the path names the
 * entry itself, as the bridge's routes do (`acp-mcp-bridge.adapter.ts`). Every other entry stays, byte for byte, and so
 * does every other field. Metadata that does not parse whole, or that still holds a bridge entry anywhere after the
 * two known lists are cleared, is refused untouched rather than guessed at.
 */

type UnpinnedMetadata =
  | { readonly kind: "clean" }
  | { readonly kind: "unpinned"; readonly removed: number; readonly metadata: Uint8Array }
  | { readonly kind: "refused"; readonly reason: string };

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
/** Deep enough for every message `agy` nests a server in, and a bound on the search for a stray one. */
const MAX_DEPTH = 24;

/** `McpServerSpec`'s `server_name` and `server_url`. */
const SPEC_NAME = 1;
const SPEC_URL = 6;
/** A `McpServerSpec` list holds its specs in field 2. */
const LIST_SPEC = 2;
/** Field numbers on the way from a conversation's metadata to its server lists. */
const TRAJECTORY_CREATION = 4;
const CREATION_RUN = 7;
const TRAJECTORY_CURRENT = 10;
const RUN_CONFIG = 11;
const CONFIG_BODY = 1;
const SERVERS_BLOCK = 57;
const BLOCK_LIST = 3;
/** The two places `agy` keeps a conversation's servers: as created (`4.7.11…`) and as it now stands (`10.11…`). */
const PINNED_LISTS: readonly (readonly number[])[] = [
  [TRAJECTORY_CREATION, CREATION_RUN, RUN_CONFIG, CONFIG_BODY, SERVERS_BLOCK, BLOCK_LIST],
  [TRAJECTORY_CURRENT, RUN_CONFIG, CONFIG_BODY, SERVERS_BLOCK, BLOCK_LIST],
];
const BRIDGE_URL = /^http:\/\/127\.0\.0\.1:\d+\/mcp\/(?<route>[^/?#]+)$/u;
const PERCENT_ESCAPE = /(?<escape>%[0-9A-Fa-f]{2})/u;
const HEX = 16;
/** How `agy` names a server Desktop names otherwise (`acp-mcp-status.policy.ts`): `Claude Browser` is `Claude_Browser`. */
const NOT_IN_AGY_NAME = /[^A-Za-z0-9_-]/gu;
const decoder = new TextDecoder();
const encoder = new TextEncoder();
const REPLACEMENT = "\uFFFD";
/** A route segment `encodeURIComponent` could have written: every `%` starts a whole escape. */
const ENCODED_SEGMENT = /^(?:[^%]|%[0-9A-Fa-f]{2})*$/u;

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

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** A length-delimited field written whole: its tag as it was, then the new value's length and the value. */
function rewrittenField(bytes: Uint8Array, field: WireField, value: Uint8Array): Uint8Array {
  const tagEnd = readVarint(bytes, field.start)?.next ?? field.start;
  return concat([bytes.subarray(field.start, tagEnd), Uint8Array.from(encodeVarint(value.length)), value]);
}

/** A percent-encoded segment's bytes, without `decodeURIComponent`, which throws on a segment that is not UTF-8. */
function unescapedBytesOf(segment: string): number[] {
  const out: number[] = [];
  for (const piece of segment.split(PERCENT_ESCAPE)) {
    if (piece.startsWith("%")) {
      out.push(Number.parseInt(piece.slice(1), HEX));
    } else {
      out.push(...encoder.encode(piece));
    }
  }
  return out;
}

/** True for a server the launcher's bridge served: its URL is the bridge's route for the server's own name. */
function isBridgeSpec(spec: Uint8Array): boolean {
  const fields = fieldsOf(spec);
  const name = fields?.findLast((field) => field.field === SPEC_NAME && field.wire === WIRE_BYTES);
  const url = fields?.findLast((field) => field.field === SPEC_URL && field.wire === WIRE_BYTES);
  if (name === undefined || url === undefined) {
    return false;
  }
  const route = BRIDGE_URL.exec(textOf(fieldValueOf(spec, url)) ?? "")?.groups?.route;
  const ownName = textOf(fieldValueOf(spec, name));
  if (route === undefined || ownName === undefined || !ENCODED_SEGMENT.test(route)) {
    return false;
  }
  const routeName = textOf(Uint8Array.from(unescapedBytesOf(route)));
  return (
    routeName !== undefined &&
    routeName.replace(NOT_IN_AGY_NAME, "_") === ownName.replace(NOT_IN_AGY_NAME, "_")
  );
}

interface Rewrite {
  readonly bytes: Uint8Array;
  readonly removed: number;
}

/** A server list without the bridge's specs. */
function listWithoutBridge(list: Uint8Array): Rewrite | undefined {
  const fields = fieldsOf(list);
  if (fields === undefined) {
    return undefined;
  }
  const kept = fields.filter(
    (field) =>
      !(field.field === LIST_SPEC && field.wire === WIRE_BYTES && isBridgeSpec(fieldValueOf(list, field))),
  );
  return {
    bytes: concat(kept.map((field) => list.subarray(field.start, field.end))),
    removed: fields.length - kept.length,
  };
}

/** `message` with every list at `path` rewritten; none when a message on the way does not parse. */
function rewrittenAt(message: Uint8Array, path: readonly number[]): Rewrite | undefined {
  const [head, ...rest] = path;
  if (head === undefined) {
    return listWithoutBridge(message);
  }
  const fields = fieldsOf(message);
  if (fields === undefined) {
    return undefined;
  }
  const parts: Uint8Array[] = [];
  let removed = 0;
  for (const field of fields) {
    let part = message.subarray(field.start, field.end);
    if (field.field === head && field.wire === WIRE_BYTES) {
      const inner = rewrittenAt(fieldValueOf(message, field), rest);
      if (inner === undefined) {
        return undefined;
      }
      if (inner.removed > 0) {
        removed += inner.removed;
        part = rewrittenField(message, field, inner.bytes);
      }
    }
    parts.push(part);
  }
  return { bytes: concat(parts), removed };
}

/** Whether a bridge spec stands anywhere in `message`, at any depth a message parses to. */
function holdsBridgeSpec(message: Uint8Array, depth: number): boolean {
  const fields = fieldsOf(message);
  if (fields === undefined || depth > MAX_DEPTH) {
    return false;
  }
  if (isBridgeSpec(message)) {
    return true;
  }
  return fields.some(
    (field) =>
      field.wire === WIRE_BYTES &&
      field.end > field.valueStart &&
      holdsBridgeSpec(fieldValueOf(message, field), depth + 1),
  );
}

/** A conversation's metadata without the launcher bridge's servers, or why it is left as it is. */
function unpinnedBridgeServersOf(metadata: Uint8Array): UnpinnedMetadata {
  if (fieldsOf(metadata) === undefined) {
    return { kind: "refused", reason: "its metadata is not the protobuf agy writes" };
  }
  let bytes = metadata;
  let removed = 0;
  for (const path of PINNED_LISTS) {
    const rewrite = rewrittenAt(bytes, path);
    if (rewrite === undefined) {
      return { kind: "refused", reason: `its metadata does not parse at ${path.join(".")}` };
    }
    ({ bytes } = rewrite);
    removed += rewrite.removed;
  }
  if (holdsBridgeSpec(bytes, 0)) {
    return {
      kind: "refused",
      reason: "its metadata holds a bridge server where agy is not known to keep one",
    };
  }
  if (removed === 0) {
    return { kind: "clean" };
  }
  return { kind: "unpinned", removed, metadata: bytes };
}

export type { UnpinnedMetadata };
export { unpinnedBridgeServersOf };
