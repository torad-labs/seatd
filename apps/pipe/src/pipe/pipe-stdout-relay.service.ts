import { isPlainRecord, stringProperty } from "./pipe-child-seats.policy.ts";
import { permissionModeSaidBy } from "./pipe-permission-mode.policy.ts";

/*
 * Newline-safe stdout serializer for Desktop pipe seats: passes every child stdout byte through unchanged while
 * learning the live stream-json `session_id` and the permission mode the program last said it is in, and inserting
 * synthetic lines (such as child-seat task frames) strictly at newline boundaries across child process swaps.
 */

const NEWLINE = 0x0a;
const encoder = new TextEncoder();
const LINE_END = new Uint8Array([NEWLINE]);

interface StdoutRelay {
  attach(source: AsyncIterable<Uint8Array>): Promise<void>;
  insertLine(line: string): void;
  sessionId(): string | undefined;
  /**
   * The permission mode the program said it moved to since this was last asked, once: whoever asks holds the mode
   * from then on, so a mode Desktop sets later is not undone by an older word of the program's.
   */
  takeModeSaid(): string | undefined;
}

interface RelayBuffer {
  writeStdout(bytes: Uint8Array): void;
  readonly onLine: ((line: string) => void) | undefined;
  readonly onError: ((line: string) => void) | undefined;
  readonly queued: Uint8Array[];
  isAtBoundary: boolean;
  learnedSessionId: string | undefined;
  modeSaid: string | undefined;
  readonly decoder: TextDecoder;
  lineBuffer: string;
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function learnSessionId(buffer: RelayBuffer, rawLine: string): void {
  if (buffer.learnedSessionId !== undefined || !rawLine.includes("session_id")) {
    return;
  }
  try {
    const parsed: unknown = JSON.parse(rawLine);
    if (isPlainRecord(parsed)) {
      const candidate = stringProperty(parsed, "session_id");
      if (candidate !== undefined && candidate.length > 0) {
        buffer.learnedSessionId = candidate;
      }
    }
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return;
    }
    throw error;
  }
}

function flushQueued(buffer: RelayBuffer): void {
  if (!buffer.isAtBoundary) {
    return;
  }
  for (const next of buffer.queued.splice(0)) {
    buffer.writeStdout(next);
  }
}

function scanChunkLines(buffer: RelayBuffer, chunk: Uint8Array): void {
  buffer.lineBuffer += buffer.decoder.decode(chunk, { stream: true });
  let newline = buffer.lineBuffer.indexOf("\n");
  while (newline !== -1) {
    const line = buffer.lineBuffer.slice(0, newline).trim();
    buffer.lineBuffer = buffer.lineBuffer.slice(newline + 1);
    if (line.length > 0) {
      learnSessionId(buffer, line);
      buffer.modeSaid = permissionModeSaidBy(line) ?? buffer.modeSaid;
      buffer.onLine?.(line);
    }
    newline = buffer.lineBuffer.indexOf("\n");
  }
}

function writeChunk(buffer: RelayBuffer, chunk: Uint8Array): void {
  if (chunk.length === 0) {
    return;
  }
  scanChunkLines(buffer, chunk);
  let at = 0;
  while (at < chunk.length) {
    const end = chunk.indexOf(NEWLINE, at);
    if (end === -1) {
      buffer.isAtBoundary = false;
      buffer.writeStdout(chunk.subarray(at));
      return;
    }
    buffer.writeStdout(chunk.subarray(at, end + 1));
    buffer.isAtBoundary = true;
    flushQueued(buffer);
    at = end + 1;
  }
}

/** Creates a stdout relay that writes child output unchanged and inserts synthetic lines at newline boundaries. */
function createStdoutRelay(
  writeStdout: (bytes: Uint8Array) => void,
  options?: {
    readonly initialSessionId?: string | undefined;
    readonly onLine?: ((line: string) => void) | undefined;
    readonly onError?: ((line: string) => void) | undefined;
  },
): StdoutRelay {
  const buffer: RelayBuffer = {
    writeStdout,
    onLine: options?.onLine,
    onError: options?.onError,
    queued: [],
    isAtBoundary: true,
    learnedSessionId: options?.initialSessionId,
    modeSaid: undefined,
    decoder: new TextDecoder(),
    lineBuffer: "",
  };
  return {
    attach: async (source: AsyncIterable<Uint8Array>): Promise<void> => {
      try {
        for await (const chunk of source) {
          writeChunk(buffer, chunk);
        }
      } catch (error: unknown) {
        buffer.onError?.(`seatd-pipe: child stdout stream failed: ${describeError(error)}`);
      } finally {
        if (!buffer.isAtBoundary) {
          buffer.writeStdout(LINE_END);
        }
        buffer.isAtBoundary = true;
        buffer.lineBuffer = "";
        buffer.decoder.decode();
        flushQueued(buffer);
      }
    },
    insertLine: (line: string): void => {
      const encoded = encoder.encode(`${line}\n`);
      if (buffer.isAtBoundary) {
        buffer.writeStdout(encoded);
        return;
      }
      buffer.queued.push(encoded);
    },
    sessionId: (): string | undefined => buffer.learnedSessionId,
    takeModeSaid: (): string | undefined => {
      const said = buffer.modeSaid;
      buffer.modeSaid = undefined;
      return said;
    },
  };
}

export type { StdoutRelay };
export { createStdoutRelay };
