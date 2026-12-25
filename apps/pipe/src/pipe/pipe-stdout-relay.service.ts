import {
  authoritativeSessionIdFromJsonLine,
  controlResponseRequestIdOf,
  sessionIdFromJsonLine,
} from "./pipe-control-replay.policy.ts";
import { createModeSaidBuffer, type ModeSaidBuffer } from "./pipe-mode-said.service.ts";
import type { AttachOptions, OnAbsorbed, SessionIdSaid, StdoutRelay } from "./pipe-relay.types.ts";
import { describeError, joined } from "./pipe-relay-framing.policy.ts";
import { createStdoutQueue, type StdoutQueue } from "./pipe-stdout-queue.service.ts";
import { readStreamWithDrain } from "./pipe-stream-drain.service.ts";
import { createTaskRoster, type TaskRoster } from "./pipe-task-roster.service.ts";

/*
 * Newline-safe stdout serializer with async write backpressure, session learning, synthetic response absorption,
 * and a hold on the lines the launcher answers or rewrites itself before Claude Desktop reads them.
 */

const NEWLINE = 0x0a;
/** Byte ceiling held for synthetic-response matching; `takeLine` holds full lines regardless of length. */
const MAX_ABSORB_LINE_BYTES = 524_288;
const encoder = new TextEncoder();
const LINE_END = new Uint8Array([NEWLINE]);

interface RelayBuffer {
  readonly out: StdoutQueue;
  readonly onLine: ((line: string) => void) | undefined;
  readonly takeLine: ((line: string) => boolean) | undefined;
  readonly onError: ((line: string) => void) | undefined;
  readonly queued: string[];
  readonly roster: TaskRoster;
  readonly absorbedResponses: Map<string, OnAbsorbed | undefined>;
  pendingBytes: Uint8Array[];
  pendingByteCount: number;
  isStreamingOversized: boolean;
  isAtBoundary: boolean;
  learnedSessionId: string | undefined;
  sessionIdSaid: string | undefined;
  readonly priorSessionIds: Set<string>;
  readonly modeSaid: ModeSaidBuffer;
  readonly decoder: TextDecoder;
  lineBuffer: string;
}

function processLine(buffer: RelayBuffer, rawLine: string): void {
  const trimmed = rawLine.trim();
  if (trimmed.length === 0) {
    return;
  }
  const authoritative = authoritativeSessionIdFromJsonLine(trimmed);
  if (authoritative === undefined) {
    buffer.learnedSessionId ??= sessionIdFromJsonLine(trimmed);
  } else {
    if (buffer.sessionIdSaid !== undefined && buffer.sessionIdSaid !== authoritative) {
      buffer.priorSessionIds.add(buffer.sessionIdSaid);
    }
    buffer.priorSessionIds.delete(authoritative);
    buffer.learnedSessionId = authoritative;
    buffer.sessionIdSaid = authoritative;
  }
  buffer.modeSaid.note(trimmed);
  buffer.onLine?.(trimmed);
}

function writeInserted(buffer: RelayBuffer, line: string): void {
  const text = buffer.roster.mergedLine("seats", line) ?? line;
  buffer.out.write(encoder.encode(`${text}\n`));
}

function flushQueued(buffer: RelayBuffer): void {
  if (!buffer.isAtBoundary || buffer.pendingBytes.length > 0) {
    return;
  }
  for (const next of buffer.queued.splice(0)) {
    writeInserted(buffer, next);
  }
}

function tryAbsorbLine(buffer: RelayBuffer, text: string, isUnanswered: boolean): boolean {
  const requestId = buffer.absorbedResponses.size > 0 && controlResponseRequestIdOf(text.trim());
  if (typeof requestId === "string" && buffer.absorbedResponses.has(requestId)) {
    const callback = buffer.absorbedResponses.get(requestId);
    buffer.absorbedResponses.delete(requestId);
    callback?.(text.trim(), isUnanswered);
    return true;
  }
  return false;
}

function emitBufferedLine(buffer: RelayBuffer, bytes: Uint8Array, isAtEof: boolean): void {
  const text = new TextDecoder().decode(bytes);
  if (!(tryAbsorbLine(buffer, text, false) || buffer.takeLine?.(text.trim()) === true)) {
    const merged = buffer.roster.mergedLine("program", text);
    if (merged === undefined) {
      buffer.out.write(bytes);
      if (isAtEof && bytes.at(-1) !== NEWLINE) {
        buffer.out.write(LINE_END);
      }
    } else {
      buffer.out.write(encoder.encode(`${merged}\n`));
    }
  }
  buffer.isAtBoundary = true;
  processLine(buffer, text);
  flushQueued(buffer);
}

function flushPendingBytes(buffer: RelayBuffer): Uint8Array {
  const combined = joined(buffer.pendingBytes);
  buffer.pendingBytes = [];
  buffer.pendingByteCount = 0;
  return combined;
}

function flushOversizedPending(buffer: RelayBuffer): void {
  if (buffer.pendingBytes.length === 0) {
    return;
  }
  const combined = flushPendingBytes(buffer);
  buffer.isStreamingOversized = true;
  buffer.isAtBoundary = false;
  buffer.lineBuffer += buffer.decoder.decode(combined, { stream: true });
  buffer.out.write(combined);
}

function drainLineBuffer(buffer: RelayBuffer): void {
  let newline = buffer.lineBuffer.indexOf("\n");
  while (newline !== -1) {
    const line = buffer.lineBuffer.slice(0, newline);
    buffer.lineBuffer = buffer.lineBuffer.slice(newline + 1);
    processLine(buffer, line);
    newline = buffer.lineBuffer.indexOf("\n");
  }
}

function writeDirectSegment(buffer: RelayBuffer, segment: Uint8Array): void {
  buffer.lineBuffer += buffer.decoder.decode(segment, { stream: true });
  drainLineBuffer(buffer);
  buffer.out.write(segment);
  if (segment.at(-1) === NEWLINE) {
    buffer.isAtBoundary = true;
    buffer.isStreamingOversized = false;
    flushQueued(buffer);
  } else {
    buffer.isAtBoundary = false;
  }
}

/** True when the next bytes are held until their line is whole: one the launcher may keep, or one being held. */
function isLineHeld(buffer: RelayBuffer): boolean {
  if (buffer.isStreamingOversized) {
    return false;
  }
  const mayBeKept = buffer.absorbedResponses.size > 0 || buffer.takeLine !== undefined;
  return (buffer.isAtBoundary && mayBeKept) || buffer.pendingBytes.length > 0;
}

/** Holds a piece of a line, and reads the line once it is whole or lets it go once it is too long to be an answer. */
function holdSlice(buffer: RelayBuffer, slice: Uint8Array, isLineEnd: boolean): void {
  buffer.pendingBytes.push(slice.slice());
  buffer.pendingByteCount += slice.length;
  if (isLineEnd) {
    emitBufferedLine(buffer, flushPendingBytes(buffer), false);
  } else if (buffer.takeLine === undefined && buffer.pendingByteCount > MAX_ABSORB_LINE_BYTES) {
    flushOversizedPending(buffer);
  }
}

function writeChunk(buffer: RelayBuffer, chunk: Uint8Array): Promise<void> {
  let at = 0;
  while (at < chunk.length) {
    const end = chunk.indexOf(NEWLINE, at);
    const hasNewline = end !== -1;
    let stop = chunk.length;
    if (hasNewline) {
      stop = end + 1;
    }
    const slice = chunk.subarray(at, stop);
    if (isLineHeld(buffer)) {
      holdSlice(buffer, slice, hasNewline);
    } else {
      writeDirectSegment(buffer, slice);
    }
    at = stop;
  }
  return buffer.out.done();
}

function flushOnEof(buffer: RelayBuffer): Promise<void> {
  if (buffer.pendingBytes.length > 0) {
    emitBufferedLine(buffer, flushPendingBytes(buffer), true);
  } else {
    if (!buffer.isAtBoundary) {
      buffer.out.write(LINE_END);
    }
    buffer.lineBuffer += buffer.decoder.decode();
    drainLineBuffer(buffer);
    if (buffer.lineBuffer.length > 0) {
      processLine(buffer, buffer.lineBuffer);
      buffer.lineBuffer = "";
    }
  }
  buffer.isAtBoundary = true;
  buffer.isStreamingOversized = false;
  flushQueued(buffer);
  return buffer.out.done();
}

async function attachStream(
  buffer: RelayBuffer,
  source: AsyncIterable<Uint8Array>,
  attachOptions?: AttachOptions,
): Promise<void> {
  buffer.roster.replaceProgram();
  buffer.sessionIdSaid = undefined;
  buffer.priorSessionIds.clear();
  // What the program before it said of its mode was the word of that program: a replacement starts said nothing.
  buffer.modeSaid.restart();
  try {
    await readStreamWithDrain(source, {
      onChunk: (chunk: Uint8Array): Promise<void> => writeChunk(buffer, chunk),
      drain: attachOptions?.drain,
      onError: buffer.onError,
    });
  } catch (error: unknown) {
    buffer.onError?.(`seatd-pipe: child stdout stream failed: ${describeError(error)}`);
  } finally {
    await flushOnEof(buffer);
  }
}

function insert(buffer: RelayBuffer, line: string, isUnanswered: boolean): void {
  if (tryAbsorbLine(buffer, line, isUnanswered)) {
    return;
  }
  if (buffer.isAtBoundary && buffer.pendingBytes.length === 0) {
    writeInserted(buffer, line);
  } else {
    buffer.queued.push(line);
  }
}

/** Creates a stdout relay that writes child output unchanged and inserts synthetic lines at newline boundaries. */
function createStdoutRelay(
  writeStdout: (bytes: Uint8Array) => void | Promise<void>,
  options?: {
    readonly initialSessionId?: string | undefined;
    readonly onLine?: ((line: string) => void) | undefined;
    /** Asked of each whole line before it is written: true keeps it from Desktop, for the asker to write or answer. */
    readonly takeLine?: ((line: string) => boolean) | undefined;
    readonly onError?: ((line: string) => void) | undefined;
  },
): StdoutRelay {
  const buffer: RelayBuffer = {
    out: createStdoutQueue(writeStdout, options?.onError),
    onLine: options?.onLine,
    takeLine: options?.takeLine,
    onError: options?.onError,
    queued: [],
    roster: createTaskRoster(),
    absorbedResponses: new Map(),
    pendingBytes: [],
    pendingByteCount: 0,
    isStreamingOversized: false,
    isAtBoundary: true,
    learnedSessionId: options?.initialSessionId,
    sessionIdSaid: undefined,
    priorSessionIds: new Set(),
    modeSaid: createModeSaidBuffer(),
    decoder: new TextDecoder(),
    lineBuffer: "",
  };
  return {
    attach: (source: AsyncIterable<Uint8Array>, attachOptions?: AttachOptions): Promise<void> =>
      attachStream(buffer, source, attachOptions),
    insertLine: (line: string): void => insert(buffer, line, false),
    insertUnanswered: (line: string): void => insert(buffer, line, true),
    absorbResponse: (requestId: string, onAbsorbed?: OnAbsorbed): (() => void) => {
      buffer.absorbedResponses.set(requestId, onAbsorbed);
      return (): void => {
        if (buffer.absorbedResponses.get(requestId) === onAbsorbed) {
          buffer.absorbedResponses.delete(requestId);
        }
      };
    },
    flush: (): Promise<void> => buffer.out.done(),
    sessionId: (): string | undefined => buffer.learnedSessionId,
    takeSessionIdSaid: (): SessionIdSaid | undefined => {
      if (buffer.sessionIdSaid === undefined) {
        return undefined;
      }
      const said: SessionIdSaid = { id: buffer.sessionIdSaid, priorIds: new Set(buffer.priorSessionIds) };
      buffer.sessionIdSaid = undefined;
      buffer.priorSessionIds.clear();
      return said;
    },
    takeModeSaid: (): string | undefined => buffer.modeSaid.take(),
    endModeSaid: (): void => buffer.modeSaid.end(),
  };
}

export type { StdoutRelay, SwitchStdoutRelay } from "./pipe-relay.types.ts";
export { createStdoutRelay };
