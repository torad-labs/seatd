import { messageOf } from "@seatd/protocol/thrown-error";
import { controlResponseRequestIdOf } from "./pipe-control-replay.policy.ts";
import { createProgramSaid, type ProgramSaid } from "./pipe-program-said.service.ts";
import type { AttachOptions, OnAbsorbed, StdoutRelay } from "./pipe-relay.types.ts";
import { joined } from "./pipe-relay-framing.policy.ts";
import { createStdoutQueue, type StdoutQueue } from "./pipe-stdout-queue.service.ts";
import { readStreamWithDrain } from "./pipe-stream-drain.service.ts";
import { createTaskRoster, type TaskRoster } from "./pipe-task-roster.service.ts";

/*
 * Newline-safe stdout serializer with async write backpressure, synthetic response absorption, what the program says,
 * and a hold on the lines the launcher answers or rewrites itself before Claude Desktop reads them.
 */

const NEWLINE = 0x0a;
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
  /** The pieces of a line that is not whole yet. */
  pendingBytes: Uint8Array[];
  readonly said: ProgramSaid;
}

function processLine(buffer: RelayBuffer, rawLine: string): void {
  const trimmed = rawLine.trim();
  if (trimmed.length === 0) {
    return;
  }
  buffer.said.note(trimmed);
  buffer.onLine?.(trimmed);
  buffer.said.noteWork(trimmed);
}

function writeInserted(buffer: RelayBuffer, line: string): void {
  const text = buffer.roster.mergedLine("seats", line) ?? line;
  buffer.out.write(encoder.encode(`${text}\n`));
}

function flushQueued(buffer: RelayBuffer): void {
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

/** Reads the held line and passes it on, unless the launcher keeps it: whole, or, at EOF, as far as it came. */
function emitHeldLine(buffer: RelayBuffer, isAtEof: boolean): void {
  const bytes = joined(buffer.pendingBytes);
  buffer.pendingBytes = [];
  const text = new TextDecoder().decode(bytes);
  if (!(tryAbsorbLine(buffer, text, false) || buffer.takeLine?.(text.trim()) === true)) {
    const merged = buffer.roster.mergedLine("program", text);
    if (merged === undefined) {
      buffer.out.write(bytes);
      if (isAtEof) {
        buffer.out.write(LINE_END);
      }
    } else {
      buffer.out.write(encoder.encode(`${merged}\n`));
    }
  }
  processLine(buffer, text);
  flushQueued(buffer);
}

function writeChunk(buffer: RelayBuffer, chunk: Uint8Array): Promise<void> {
  let at = 0;
  while (at < chunk.length) {
    const newline = chunk.indexOf(NEWLINE, at);
    if (newline === -1) {
      buffer.pendingBytes.push(chunk.slice(at));
      break;
    }
    buffer.pendingBytes.push(chunk.slice(at, newline + 1));
    emitHeldLine(buffer, false);
    at = newline + 1;
  }
  return buffer.out.done();
}

function flushOnEof(buffer: RelayBuffer): Promise<void> {
  if (buffer.pendingBytes.length > 0) {
    emitHeldLine(buffer, true);
  }
  return buffer.out.done();
}

async function attachStream(
  buffer: RelayBuffer,
  source: AsyncIterable<Uint8Array>,
  attachOptions?: AttachOptions,
): Promise<void> {
  buffer.roster.replaceProgram();
  buffer.said.restart();
  try {
    await readStreamWithDrain(source, {
      onChunk: (chunk: Uint8Array): Promise<void> => writeChunk(buffer, chunk),
      drain: attachOptions?.drain,
      onError: buffer.onError,
    });
  } catch (error: unknown) {
    buffer.onError?.(`seatd-pipe: child stdout stream failed: ${messageOf(error)}`);
  } finally {
    await flushOnEof(buffer);
  }
}

function insert(buffer: RelayBuffer, line: string, isUnanswered: boolean): void {
  if (tryAbsorbLine(buffer, line, isUnanswered)) {
    return;
  }
  if (buffer.pendingBytes.length === 0) {
    writeInserted(buffer, line);
  } else {
    buffer.queued.push(line);
  }
}

/** Creates a stdout relay that writes child output unchanged and inserts synthetic lines at newline boundaries. */
function createStdoutRelay(
  writeStdout: (bytes: Uint8Array) => void | Promise<void>,
  options?: {
    readonly onLine?: ((line: string) => void) | undefined;
    /** Asked of each whole line before it is written: true keeps it from Desktop, for the asker to write or answer. */
    readonly takeLine?: ((line: string) => boolean) | undefined;
    readonly onError?: ((line: string) => void) | undefined;
    /** Called when what the running program runs beside its turns has changed. */
    readonly onWorkChanged?: (() => void) | undefined;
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
    said: createProgramSaid(options?.onWorkChanged),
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
    sessionId: buffer.said.sessionId,
    takeSessionIdSaid: buffer.said.takeSessionId,
    takeModeSaid: buffer.said.take,
    runningWork: buffer.said.runningWork,
    endProgramSaid: buffer.said.end,
  };
}

export type { StdoutRelay, SwitchStdoutRelay } from "./pipe-relay.types.ts";
export { createStdoutRelay };
