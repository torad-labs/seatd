import { isJsonObjectValue } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import type { AdapterFact, Fields } from "./pipe-interfaces.types.ts";
import { isCoreFact } from "./pipe-interfaces-core.ts";
import type {
  PipeFactFrameBody,
  PipeOutputFrameBody,
  PipeStreamV2End,
  PipeStreamV2Failure,
  PipeStreamV2FailureKind,
  PipeStreamV2Frame,
  PipeStreamV2Push,
} from "./pipe-stream-v2.types.ts";
import { frameFromWireObject, wireObjectFromFrame } from "./pipe-stream-v2-parse.ts";
import { err, ok, type Result } from "./protocol-result.ts";

/** Maximum serialized NDJSON line length including the trailing LF. */
const MAX_PIPE_V2_LINE_BYTES = 65_536;
const LINE_FEED = 0x0a;
const OPEN_BRACE = 0x7b;
const textEncoder = new TextEncoder();

function failureOf(kind: PipeStreamV2FailureKind, reason: string): PipeStreamV2Failure {
  return { kind, reason };
}

const INVALID_FRAME: PipeStreamV2Failure = failureOf("malformed", "not a Pipe Stream v2 frame");

/** Parses one LF-stripped UTF-8 byte slice into a validated Pipe Stream v2 frame. */
function parsePipeStreamV2Line(
  line: Uint8Array,
  decoder: TextDecoder = new TextDecoder("utf-8", { fatal: true }),
): Result<PipeStreamV2Frame, PipeStreamV2Failure> {
  if (line.byteLength >= MAX_PIPE_V2_LINE_BYTES) {
    return err(failureOf("oversize", `a line exceeds ${MAX_PIPE_V2_LINE_BYTES} bytes`));
  }
  try {
    const text = decoder.decode(line);
    if (line[0] === OPEN_BRACE && text.endsWith("}")) {
      const parsed: JsonValue = JSON.parse(text);
      if (isJsonObjectValue(parsed)) {
        const frame = frameFromWireObject(parsed);
        if (frame !== undefined) {
          return ok(frame);
        }
      }
    }
  } catch (error: unknown) {
    if (!(error instanceof SyntaxError || error instanceof TypeError)) {
      throw error;
    }
  }
  return err(INVALID_FRAME);
}

/** Validates and encodes one Pipe Stream v2 frame as an LF-terminated UTF-8 NDJSON line. */
function encodePipeStreamV2Frame(frame: PipeStreamV2Frame): Result<Uint8Array, PipeStreamV2Failure> {
  const wire = wireObjectFromFrame(frame);
  if (wire === undefined) {
    return err(INVALID_FRAME);
  }
  const line = textEncoder.encode(`${JSON.stringify(wire)}\n`);
  if (line.byteLength > MAX_PIPE_V2_LINE_BYTES) {
    return err(failureOf("oversize", `a frame exceeds ${MAX_PIPE_V2_LINE_BYTES} bytes`));
  }
  return ok(line);
}

/** Recovers the exact raw bytes carried by an output frame (`text` or `base64`). */
function decodeOutputFrameBytes(frame: PipeOutputFrameBody): Uint8Array {
  if ("text" in frame) {
    return textEncoder.encode(frame.text);
  }
  return Uint8Array.fromBase64(frame.base64);
}

function jsonValueOf(value: unknown): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((fieldValue) => jsonValueOf(fieldValue));
  }
  if (typeof value === "object" && value !== null) {
    const entries: [string, JsonValue][] = [];
    for (const [key, fieldValue] of Object.entries(value)) {
      if (fieldValue !== undefined) {
        entries.push([key, jsonValueOf(fieldValue)]);
      }
    }
    return Object.fromEntries(entries);
  }
  return null;
}

function jsonObjectOf(fields: Fields): JsonObject {
  const entries: [string, JsonValue][] = [];
  for (const [key, fieldValue] of Object.entries(fields)) {
    if (fieldValue !== undefined) {
      entries.push([key, jsonValueOf(fieldValue)]);
    }
  }
  return Object.fromEntries(entries);
}

function lifecycleOf(fact: AdapterFact): Pick<PipeFactFrameBody, "entityKind" | "entity" | "status"> {
  if (!isCoreFact(fact)) {
    return {};
  }
  switch (fact.name) {
    case "turnOpened":
      return { entityKind: "turn", entity: fact.payload.turn, status: "opened" };
    case "turnEnded":
      return { entityKind: "turn", entity: fact.payload.turn, status: fact.payload.status };
    case "promptOpened":
      return { entityKind: "prompt", entity: fact.payload.prompt, status: "opened" };
    case "promptSettled":
      return { entityKind: "prompt", entity: fact.payload.prompt, status: fact.payload.outcome };
    case "taskStarted":
      return { entityKind: "task", entity: fact.payload.task, status: "started" };
    case "taskEnded":
      return { entityKind: "task", entity: fact.payload.task, status: fact.payload.status };
    default:
      return {};
  }
}

/** Converts an `AdapterFact` into a lossless `PipeFactFrameBody` for journal persistence. */
function factBodyFromAdapterFact(fact: AdapterFact, catalogRev = 1): PipeFactFrameBody {
  return {
    kind: "fact",
    catalogRev,
    generation: fact.generation,
    ...lifecycleOf(fact),
    factId: fact.id,
    revision: fact.revision,
    fact: fact.name,
    evidence: fact.evidence,
    ...(fact.parents.length > 0 && { parents: [...fact.parents] }),
    payload: jsonObjectOf(fact.payload),
  };
}

/** Reconstructs the exact `AdapterFact` from a journaled `fact` frame. */
function adapterFactFromFrame(frame: Extract<PipeStreamV2Frame, { readonly kind: "fact" }>): AdapterFact {
  return {
    id: frame.factId ?? `seq:${frame.seq}`,
    generation: frame.generation,
    revision: frame.revision ?? String(frame.catalogRev),
    parents: frame.parents ?? [],
    evidence: frame.evidence,
    name: frame.fact,
    payload: frame.payload,
  };
}

/** Incremental NDJSON decoder for one v2 stream connection. First failure is sticky. */
class PipeStreamV2Decoder {
  readonly #textDecoder = new TextDecoder("utf-8", { fatal: true });
  readonly #line = new Uint8Array(MAX_PIPE_V2_LINE_BYTES);
  #lineLength = 0;
  #source: string | undefined;
  #firstSeq = 0;
  #lastSeq = 0;
  #isClosed: boolean;
  #isSealed: boolean;
  #hasGap: boolean;
  #failure: PipeStreamV2Failure | undefined;

  constructor() {
    this.#isClosed = false;
    this.#isSealed = false;
    this.#hasGap = false;
  }

  push(chunk: Uint8Array): PipeStreamV2Push {
    const frames: PipeStreamV2Frame[] = [];
    let start = 0;
    while (this.#failure === undefined && start < chunk.byteLength) {
      if (this.#isClosed) {
        this.#fail("after-closed", "bytes follow the closed frame");
      } else {
        start = this.#take(chunk, start, frames);
      }
    }
    return { frames, failure: this.#failure };
  }

  finish(): PipeStreamV2End {
    if (this.#failure === undefined && this.#lineLength > 0) {
      this.#fail("truncated", "the stream ended inside a frame");
    }
    return {
      failure: this.#failure,
      isClosed: this.#isClosed,
      isSealed: this.#isSealed,
      hasGap: this.#hasGap,
      omittedPrefixCount: Math.max(0, this.#firstSeq - 1),
      lastSeq: this.#lastSeq,
    };
  }

  #take(chunk: Uint8Array, start: number, frames: PipeStreamV2Frame[]): number {
    const newline = chunk.indexOf(LINE_FEED, start);
    let end = newline;
    if (end === -1) {
      end = chunk.byteLength;
    }
    const contentLength = this.#lineLength + (end - start);
    if (contentLength >= MAX_PIPE_V2_LINE_BYTES) {
      this.#fail("oversize", `a line exceeds ${MAX_PIPE_V2_LINE_BYTES} bytes`);
      return chunk.byteLength;
    }
    if (newline === -1) {
      this.#line.set(chunk.subarray(start, end), this.#lineLength);
      this.#lineLength = contentLength;
      return chunk.byteLength;
    }
    let line = chunk.subarray(start, end);
    if (this.#lineLength > 0) {
      this.#line.set(line, this.#lineLength);
      line = this.#line.subarray(0, contentLength);
    }
    this.#lineLength = 0;
    this.#accept(line, frames);
    return newline + 1;
  }

  #accept(line: Uint8Array, frames: PipeStreamV2Frame[]): void {
    const parsed = parsePipeStreamV2Line(line, this.#textDecoder);
    if (!parsed.ok) {
      this.#failure = parsed.error;
      return;
    }
    const { value: frame } = parsed;
    if (this.#isOutOfOrder(frame)) {
      return;
    }
    this.#lastSeq = frame.seq;
    if (frame.kind === "closed") {
      this.#isClosed = true;
      this.#isSealed = frame.isSealed;
    }
    if (frame.kind === "gap") {
      this.#hasGap = true;
    }
    frames.push(frame);
  }

  #isOutOfOrder(frame: PipeStreamV2Frame): boolean {
    if (this.#source === undefined) {
      this.#source = frame.source;
      this.#firstSeq = frame.seq;
      return false;
    }
    if (frame.source !== this.#source) {
      this.#fail("source-changed", "the stream changed to another source");
      return true;
    }
    if (frame.seq !== this.#lastSeq + 1) {
      this.#fail("sequence-gap", `expected seq ${this.#lastSeq + 1}, got ${frame.seq}`);
      return true;
    }
    return false;
  }

  #fail(kind: PipeStreamV2FailureKind, reason: string): void {
    this.#failure = failureOf(kind, reason);
  }
}

export {
  adapterFactFromFrame,
  decodeOutputFrameBytes,
  encodePipeStreamV2Frame,
  factBodyFromAdapterFact,
  MAX_PIPE_V2_LINE_BYTES,
  PipeStreamV2Decoder,
  parsePipeStreamV2Line,
};
