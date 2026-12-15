import { isJsonObjectValue } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { err, ok, type Result } from "./protocol-result.ts";

/** Pipe Events v1: bounded local, read-only NDJSON. See docs/pipe-events.md. */

/** The most bytes of a program's output one `data` event carries. */
const PIPE_EVENT_CHUNK_BYTES = 12_288;

/** A line, its line feed included, is at most 24 KiB: a full chunk as base64 and the fields around it fit. */
const MAX_LINE_BYTES = 24_576;
const LINE_FEED = 0x0a;
const OPEN_BRACE = 0x7b;
const MAX_BASE64_CHARS = 16_384;
// A padded group has four (==) or two (=) unused low bits. Only these final characters leave them zero.
const BASE64_TEXT = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/][AQgw]==|[A-Za-z0-9+/]{2}[AEIMQUYcgkosw048]=)?$/u;
/** What `crypto.randomUUID()` writes. */
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

const textEncoder = new TextEncoder();

/** The three pipes of the launched program the launcher relays. */
type PipeEventStream = "stdin" | "stdout" | "stderr";

/** What happened. `child` counts the launched programs from 1, in the order the launcher started them. */
type PipeEventBody =
  | { readonly kind: "started"; readonly child: number; readonly pid: number }
  | {
      readonly kind: "data";
      readonly child: number;
      readonly stream: PipeEventStream;
      readonly base64: string;
    }
  | {
      readonly kind: "exited";
      readonly child: number;
      readonly code: number | null;
      readonly signal: string | null;
    }
  | { readonly kind: "incomplete"; readonly child: number; readonly stream: PipeEventStream }
  | { readonly kind: "closed"; readonly code: number };

/** One line of the stream. `run` is one launcher's, `seq` counts its events from 1, `at` is `Date.now()`. */
type PipeEvent = PipeEventBody & {
  readonly v: 1;
  readonly run: string;
  readonly seq: number;
  readonly at: number;
};

/** Why a stream cannot be trusted past a point. None of the reasons quotes a byte of the stream. */
type PipeEventFailureKind =
  | "malformed"
  | "oversize"
  | "truncated"
  | "run-changed"
  | "sequence-gap"
  | "after-closed";

interface PipeEventFailure {
  readonly kind: PipeEventFailureKind;
  readonly reason: string;
}

/** What one `push` produced. */
interface PipeEventPush {
  /** The events this chunk completed, in order, up to the failure when there is one. */
  readonly events: readonly PipeEvent[];
  /** Set once the stream broke. The decoder then refuses every later byte. */
  readonly failure: PipeEventFailure | undefined;
}

/** What the decoder knows when the connection ends. */
interface PipeEventEnd {
  readonly failure: PipeEventFailure | undefined;
  /** True when the launcher's `closed` event arrived, which is its exit. It says nothing of the prefix. */
  readonly isClosed: boolean;
  readonly hasIncompleteStream: boolean;
  /** Events before the first one received that the replay no longer held. Zero for a stream from `seq` 1. */
  readonly omittedPrefixCount: number;
}

function failureOf(kind: PipeEventFailureKind, reason: string): PipeEventFailure {
  return { kind, reason };
}

function isWhole(value: JsonValue | undefined): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPositive(value: JsonValue | undefined): value is number {
  return isWhole(value) && value > 0;
}

function isChunk(value: JsonValue | undefined): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_BASE64_CHARS &&
    BASE64_TEXT.test(value)
  );
}

/** Construct only declared fields, even when an application passes an extended event to the encoder. */
function bodyOf(fields: JsonObject): PipeEventBody | undefined {
  const { kind, child, pid, stream, code, signal, base64 } = fields;
  if (kind === "closed" && isWhole(code)) {
    return { kind, code };
  }
  if (!isPositive(child)) {
    return undefined;
  }
  if (kind === "started" && isPositive(pid)) {
    return { kind, child, pid };
  }
  if (
    kind === "exited" &&
    ((code === null && typeof signal === "string" && signal.length > 0) || (isWhole(code) && signal === null))
  ) {
    return { kind, child, code, signal };
  }
  if (stream !== "stdin" && stream !== "stdout" && stream !== "stderr") {
    return undefined;
  }
  if (kind === "incomplete") {
    return { kind, child, stream };
  }
  if (kind === "data" && isChunk(base64)) {
    return { kind, child, stream, base64 };
  }
  return undefined;
}

function eventOf(fields: JsonObject): PipeEvent | undefined {
  const { v, run, seq, at } = fields;
  const body = bodyOf(fields);
  if (
    body !== undefined &&
    v === 1 &&
    typeof run === "string" &&
    RUN_ID.test(run) &&
    isPositive(seq) &&
    isWhole(at)
  ) {
    return { v, run, seq, at, ...body };
  }
  return undefined;
}

const INVALID = failureOf("malformed", "not a Pipe Events v1 frame");

function parseLine(line: Uint8Array, decoder: TextDecoder): Result<PipeEvent, PipeEventFailure> {
  try {
    const text = decoder.decode(line);
    if (line[0] === OPEN_BRACE && text.endsWith("}")) {
      const fields: JsonValue = JSON.parse(text);
      if (isJsonObjectValue(fields)) {
        const event = eventOf(fields);
        if (event !== undefined && Object.keys(fields).length === Object.keys(event).length) {
          return ok(event);
        }
      }
    }
  } catch (error) {
    // A decoder error can quote private process bytes. Only the category leaves this boundary.
    if (!(error instanceof SyntaxError || error instanceof TypeError)) {
      throw error;
    }
  }
  return err(INVALID);
}

function encodePipeEvent(event: PipeEvent): Result<Uint8Array, PipeEventFailure> {
  const fields = eventOf(event);
  if (fields === undefined) {
    return err(INVALID);
  }
  const line = textEncoder.encode(`${JSON.stringify(fields)}\n`);
  if (line.byteLength > MAX_LINE_BYTES) {
    return err(failureOf("oversize", "an event is longer than 24576 bytes"));
  }
  return ok(line);
}

/** One decoder per connection. Keep one bounded partial line; the first failure is final. */
class PipeEventDecoder {
  readonly #textDecoder = new TextDecoder("utf-8", { fatal: true });
  readonly #line = new Uint8Array(MAX_LINE_BYTES);
  #lineLength = 0;
  #run: string | undefined;
  #firstSeq = 0;
  #lastSeq = 0;
  #isClosed: boolean;
  #hasIncompleteStream: boolean;
  #failure: PipeEventFailure | undefined;

  constructor() {
    this.#isClosed = false;
    this.#hasIncompleteStream = false;
  }

  push(chunk: Uint8Array): PipeEventPush {
    const events: PipeEvent[] = [];
    let start = 0;
    while (this.#failure === undefined && start < chunk.byteLength) {
      if (this.#isClosed) {
        this.#fail("after-closed", "bytes follow the closed event");
      } else {
        start = this.#take(chunk, start, events);
      }
    }
    return { events, failure: this.#failure };
  }

  /** Call when the connection ends. The bytes of an unfinished line are a `truncated` failure. */
  finish(): PipeEventEnd {
    if (this.#failure === undefined && this.#lineLength > 0) {
      this.#fail("truncated", "the stream ended inside an event");
    }
    return {
      failure: this.#failure,
      hasIncompleteStream: this.#hasIncompleteStream,
      isClosed: this.#isClosed,
      omittedPrefixCount: Math.max(0, this.#firstSeq - 1),
    };
  }

  /** Reads up to the next line feed of the chunk, from `start`; the offset after it. */
  #take(chunk: Uint8Array, start: number, events: PipeEvent[]): number {
    const newline = chunk.indexOf(LINE_FEED, start);
    let end = newline;
    if (end === -1) {
      end = chunk.byteLength;
    }
    const contentLength = this.#lineLength + (end - start);
    // The line feed counts toward the limit, so a line of 24 KiB without one is already too long.
    if (contentLength >= MAX_LINE_BYTES) {
      this.#fail("oversize", "a line is longer than 24576 bytes");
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
    this.#accept(line, events);
    return newline + 1;
  }

  #accept(line: Uint8Array, events: PipeEvent[]): void {
    const parsed = parseLine(line, this.#textDecoder);
    if (!parsed.ok) {
      this.#failure = parsed.error;
      return;
    }
    const { value: event } = parsed;
    if (this.#isOutOfOrder(event)) {
      return;
    }
    this.#lastSeq = event.seq;
    this.#isClosed = event.kind === "closed";
    this.#hasIncompleteStream ||= event.kind === "incomplete";
    events.push(event);
  }

  /** Records the failure and returns true when the event is another run's or does not follow the last. */
  #isOutOfOrder(event: PipeEvent): boolean {
    if (this.#run === undefined) {
      this.#run = event.run;
      this.#firstSeq = event.seq;
      return false;
    }
    if (event.run !== this.#run) {
      this.#fail("run-changed", "the stream changed to another run");
      return true;
    }
    if (event.seq !== this.#lastSeq + 1) {
      this.#fail("sequence-gap", `expected seq ${this.#lastSeq + 1}, got ${event.seq}`);
      return true;
    }
    return false;
  }

  #fail(kind: PipeEventFailureKind, reason: string): void {
    this.#failure = failureOf(kind, reason);
  }
}

export type { PipeEvent, PipeEventBody, PipeEventEnd, PipeEventFailure, PipeEventPush, PipeEventStream };
export { encodePipeEvent, PIPE_EVENT_CHUNK_BYTES, PipeEventDecoder };
