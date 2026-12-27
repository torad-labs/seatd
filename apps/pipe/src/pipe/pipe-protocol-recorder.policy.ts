import type { ProtocolDirection } from "@seatd/protocol/pipe-recording";

/*
 * Pure protocol line framing and NDJSON record serialization for `seatd-pipe --record <dir>`
 * (docs/architecture.md). Tees raw stdin (`app->cli`) and stdout (`cli->app`) chunks into newline-delimited
 * JSON records carrying timestamp, direction, seat name, Desktop host session id, and CLI session id
 * without ever mutating or blocking the relayed byte streams.
 */

interface ProtocolRecorder {
  readonly filePath: string;
  observe(direction: ProtocolDirection, bytes: Uint8Array): void;
  flush(): void;
}

interface RecorderOptions {
  readonly recordDir: string;
  readonly seat: string;
  readonly hostSession: string | undefined;
  readonly initialCliSessionId: string | undefined;
  now(): number;
  writeLine(filePath: string, line: string): void;
  onError?(line: string): void;
}

interface DirectionBuffer {
  readonly decoder: TextDecoder;
  buffered: string;
}

const SAFE_SEAT_CHAR = /[^A-Za-z0-9._-]/gu;
const TRAILING_SLASHES = /\/+$/u;
const TRAILING_CR = /\r$/u;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Builds `<recordDir>/<safeSeat>.jsonl`, stripping trailing slashes and unsafe seat filename characters. */
function recordFilePathOf(recordDir: string, seat: string): string {
  const dir = recordDir.replace(TRAILING_SLASHES, "");
  const safeSeat = seat.replace(SAFE_SEAT_CHAR, "_");
  let name = "seat";
  if (safeSeat.length > 0 && safeSeat !== "." && safeSeat !== "..") {
    name = safeSeat;
  }
  if (dir.length === 0) {
    return `/${name}.jsonl`;
  }
  return `${dir}/${name}.jsonl`;
}

function sessionIdFromFrame(frame: unknown): string | undefined {
  if (!isRecord(frame)) {
    return undefined;
  }
  const value = frame.session_id;
  if (typeof value === "string" && value.length > 0) {
    return value;
  }
  return undefined;
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function parseLinePayload(rawLine: string): { readonly frame: unknown } | { readonly raw: string } {
  try {
    return { frame: JSON.parse(rawLine) };
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return { raw: rawLine };
    }
    throw error;
  }
}

function formatRecordLine(input: {
  readonly ts: string;
  readonly dir: ProtocolDirection;
  readonly seat: string;
  readonly hostSession: string | undefined;
  readonly cliSessionId: string | undefined;
  readonly payload: { readonly frame: unknown } | { readonly raw: string };
}): string {
  const record: Record<string, unknown> = {
    ts: input.ts,
    dir: input.dir,
    seat: input.seat,
  };
  if (input.hostSession !== undefined) {
    record.hostSession = input.hostSession;
  }
  if (input.cliSessionId !== undefined) {
    record.cliSessionId = input.cliSessionId;
  }
  if ("frame" in input.payload) {
    record.frame = input.payload.frame;
  } else {
    record.raw = input.payload.raw;
  }
  return `${JSON.stringify(record)}\n`;
}

function emitLine(
  state: {
    readonly options: RecorderOptions;
    readonly filePath: string;
    cliSessionId: string | undefined;
    hasReportedWriteError: boolean;
  },
  direction: ProtocolDirection,
  line: string,
): void {
  const trimmed = line.replace(TRAILING_CR, "");
  if (trimmed.length === 0) {
    return;
  }
  const payload = parseLinePayload(trimmed);
  if ("frame" in payload) {
    const learned = sessionIdFromFrame(payload.frame);
    if (learned !== undefined) {
      state.cliSessionId = learned;
    }
  }
  const encoded = formatRecordLine({
    ts: new Date(state.options.now()).toISOString(),
    dir: direction,
    seat: state.options.seat,
    hostSession: state.options.hostSession,
    cliSessionId: state.cliSessionId,
    payload,
  });
  try {
    state.options.writeLine(state.filePath, encoded);
  } catch (error: unknown) {
    // Recording is strictly passive; report the first write failure without disturbing the relayed session.
    if (!state.hasReportedWriteError) {
      state.hasReportedWriteError = true;
      state.options.onError?.(
        `seatd-pipe: protocol recording write to ${state.filePath} failed: ${describeError(error)}`,
      );
    }
  }
}

function drainCompleteLines(buffer: DirectionBuffer, onLine: (line: string) => void): void {
  let newline = buffer.buffered.indexOf("\n");
  while (newline !== -1) {
    const line = buffer.buffered.slice(0, newline);
    buffer.buffered = buffer.buffered.slice(newline + 1);
    onLine(line);
    newline = buffer.buffered.indexOf("\n");
  }
}

/** Creates a passive per-seat protocol recorder that tees stdin and stdout chunks into NDJSON records. */
function createProtocolRecorder(options: RecorderOptions): ProtocolRecorder {
  const filePath = recordFilePathOf(options.recordDir, options.seat);
  const state = {
    options,
    filePath,
    cliSessionId: options.initialCliSessionId,
    hasReportedWriteError: false,
  };
  const buffers: Record<ProtocolDirection, DirectionBuffer> = {
    "app->cli": { decoder: new TextDecoder(), buffered: "" },
    "cli->app": { decoder: new TextDecoder(), buffered: "" },
  };
  return {
    filePath,
    observe: (direction: ProtocolDirection, bytes: Uint8Array): void => {
      if (bytes.length === 0) {
        return;
      }
      const target = buffers[direction];
      target.buffered += target.decoder.decode(bytes, { stream: true });
      drainCompleteLines(target, (line) => emitLine(state, direction, line));
    },
    flush: (): void => {
      for (const direction of ["app->cli", "cli->app"] as const) {
        const target = buffers[direction];
        target.buffered += target.decoder.decode();
        drainCompleteLines(target, (line) => emitLine(state, direction, line));
        if (target.buffered.length > 0) {
          const tail = target.buffered;
          target.buffered = "";
          emitLine(state, direction, tail);
        }
      }
    },
  };
}

export type { ProtocolRecorder };
export { createProtocolRecorder, recordFilePathOf };
