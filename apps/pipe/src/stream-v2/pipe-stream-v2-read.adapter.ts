import { PipeStreamV2Decoder } from "@seatd/protocol/pipe-stream-v2";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import { openPipeJournalReader } from "../adapters/host-files/pipe-journal-reader.adapter.ts";
import { trustedPipeStreamV2Socket } from "../adapters/host-files/pipe-stream-v2-socket-bind.adapter.ts";
import {
  writeStderrWithBackpressure,
  writeStdoutWithBackpressure,
} from "../pipe/pipe-output-writer.adapter.ts";
import { runUntilDone } from "../pipe/pipe-stream-drain.service.ts";
import { specOf } from "./pipe-launch-profile.adapter.ts";
import { PLAIN_SINK, type ReaderSink, translatedSink } from "./pipe-reader-sink.service.ts";
import { catalogOfFrame } from "./pipe-recorded-catalog.policy.ts";
import {
  parseReadV2Args,
  READ_V2_USAGE,
  type ReadV2Mode,
  type ReadV2Options,
} from "./pipe-stream-v2-args.policy.ts";

/*
 * `seatd-pipe --read-v2 DIR [--after SEQ | --range FROM:TO | --snapshot [SEQ]] [--translator NAME]`:
 * Connects to the live `stream-v2.sock` when the launcher is running; if the launcher has already exited,
 * seamlessly discovers and reads the durable `journal.ndjson` + `identity.json` directly from disk.
 */

const EXIT_OK = 0;
const EXIT_FAILED = 1;
const EXIT_INCOMPLETE = 2;
const LINE_FEED = 0x0a;
const FRAMES_PER_WRITE = 256;
const textEncoder = new TextEncoder();

type ReadV2ExitCode = typeof EXIT_OK | typeof EXIT_FAILED | typeof EXIT_INCOMPLETE;

interface LiveReaderState {
  readonly sink: ReaderSink;
  readonly decoder: PipeStreamV2Decoder;
  written: Promise<void>;
  problem: string | undefined;
  hasSnapshotPending: boolean;
  pendingSnapshotLine: Uint8Array;
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function formatSnapshotLine(snapshot: object): Uint8Array {
  return textEncoder.encode(`${JSON.stringify({ v: 2, kind: "snapshot", snapshot })}\n`);
}

/** The frames a request asks for, in pieces small enough to hold. */
function* partsOf(frames: Iterable<PipeStreamV2Frame>, toSeq: number): Generator<PipeStreamV2Frame[], void> {
  let part: PipeStreamV2Frame[] = [];
  for (const frame of frames) {
    if (frame.seq > toSeq) {
      break;
    }
    part.push(frame);
    if (part.length === FRAMES_PER_WRITE) {
      yield part;
      part = [];
    }
  }
  if (part.length > 0) {
    yield part;
  }
}

async function sayError(message: string): Promise<void> {
  try {
    await writeStderrWithBackpressure(textEncoder.encode(`seatd-pipe: ${message}\n`));
  } catch (error: unknown) {
    if (!(error instanceof Error)) {
      throw error;
    }
  }
}

async function readFromJournalDisk(
  directory: string,
  request: ReadV2Mode,
  sink: ReaderSink,
): Promise<ReadV2ExitCode> {
  try {
    const { reader, recovery } = openPipeJournalReader(directory);
    const { lastSeq } = reader.identity();
    if (request.mode === "after" && request.cursorSeq > lastSeq) {
      await sayError(`the journal ends at ${lastSeq}, and holds nothing after ${request.cursorSeq}`);
      return EXIT_INCOMPLETE;
    }
    let frames: Iterable<PipeStreamV2Frame>;
    let toSeq = Number.POSITIVE_INFINITY;
    if (request.mode === "range") {
      frames = reader.from(request.fromSeq);
      ({ toSeq } = request);
    } else if (request.mode === "snapshot") {
      const snapshot = reader.snapshotAt(request.seq);
      await writeStdoutWithBackpressure(formatSnapshotLine(snapshot));
      frames = reader.from(snapshot.atSeq + 1);
    } else {
      frames = reader.from(request.cursorSeq + 1);
    }
    const parts = partsOf(frames, toSeq);
    await runUntilDone(parts.next(), async (part) => {
      if (part.done === true) {
        return { kind: "done" };
      }
      await sink.write(part.value);
      return { kind: "continue", next: parts.next() };
    });
    if (recovery.truncatedBytes > 0) {
      await sayError(`journal has ${recovery.truncatedBytes} unrecovered torn trailing bytes`);
      return EXIT_INCOMPLETE;
    }
    const identity = reader.identity();
    if (request.mode !== "range" && !identity.isSealed) {
      await sayError(`journal is not sealed (health=${identity.health})`);
      return EXIT_INCOMPLETE;
    }
    return EXIT_OK;
  } catch (error: unknown) {
    await sayError(`cannot read journal at ${directory}: ${errorMessageOf(error)}`);
    return EXIT_FAILED;
  }
}

function tryTrustedSocket(directory: string): string | undefined {
  try {
    return trustedPipeStreamV2Socket(directory);
  } catch (error: unknown) {
    if (error instanceof Error) {
      return undefined;
    }
    throw error;
  }
}

function writeOut(socket: Bun.Socket, state: LiveReaderState, write: () => Promise<void>): void {
  socket.pause();
  state.written = state.written
    .then(write)
    .then(() => socket.resume())
    .catch((error: unknown) => {
      state.problem = errorMessageOf(error);
      socket.terminate();
    });
}

function consumeLiveChunk(socket: Bun.Socket, chunk: Uint8Array, state: LiveReaderState): void {
  let bodyChunk = chunk;
  if (state.hasSnapshotPending) {
    const merged = new Uint8Array(state.pendingSnapshotLine.byteLength + chunk.byteLength);
    merged.set(state.pendingSnapshotLine, 0);
    merged.set(chunk, state.pendingSnapshotLine.byteLength);
    const newline = merged.indexOf(LINE_FEED);
    if (newline === -1) {
      state.pendingSnapshotLine = merged;
      return;
    }
    state.hasSnapshotPending = false;
    const line = merged.slice(0, newline + 1);
    writeOut(socket, state, () => writeStdoutWithBackpressure(line));
    bodyChunk = merged.subarray(newline + 1);
  }
  if (bodyChunk.byteLength === 0) {
    return;
  }
  const pushed = state.decoder.push(bodyChunk);
  if (pushed.frames.length > 0) {
    writeOut(socket, state, () => state.sink.write(pushed.frames));
  }
  if (pushed.failure !== undefined) {
    socket.terminate();
  }
}

async function readFromLiveSocket(
  socketPath: string,
  request: ReadV2Mode,
  sink: ReaderSink,
): Promise<ReadV2ExitCode | "fallback"> {
  const ended = Promise.withResolvers<void>();
  const state: LiveReaderState = {
    sink,
    decoder: new PipeStreamV2Decoder(),
    written: Promise.resolve(),
    problem: undefined,
    hasSnapshotPending: request.mode === "snapshot",
    pendingSnapshotLine: new Uint8Array(0),
  };
  let connected: Bun.Socket;
  try {
    connected = await Bun.connect({
      unix: socketPath,
      socket: {
        binaryType: "uint8array",
        data: (socket: Bun.Socket, chunk: Uint8Array): void => consumeLiveChunk(socket, chunk, state),
        end: (peer: Bun.Socket): void => {
          peer.end();
        },
        close: (): void => ended.resolve(),
        error: (_peer: Bun.Socket, error: Error): void => {
          state.problem = error.message;
        },
      },
    });
  } catch (error: unknown) {
    if (error instanceof Error) {
      return "fallback";
    }
    throw error;
  }
  const reqBytes = textEncoder.encode(`${JSON.stringify(request)}\n`);
  const sent = connected.write(reqBytes);
  if (sent < reqBytes.byteLength) {
    connected.terminate();
    return "fallback";
  }
  await ended.promise;
  await state.written;
  const finished = state.decoder.finish();
  if (state.problem !== undefined || finished.failure !== undefined) {
    await sayError(state.problem ?? finished.failure?.reason ?? "stream-v2 read failed");
    return EXIT_FAILED;
  }
  const isUnsealed = !(finished.isClosed && finished.isSealed);
  if (request.mode !== "range" && isUnsealed) {
    return EXIT_INCOMPLETE;
  }
  return EXIT_OK;
}

/** Where the frames go. A translator reads by the catalog the journal starts with, wherever the reader starts. */
async function sinkOf({ directory, translator }: ReadV2Options): Promise<ReaderSink> {
  if (translator === undefined) {
    return PLAIN_SINK;
  }
  const { reader } = openPipeJournalReader(directory);
  const { value: first } = reader.from(0)[Symbol.iterator]().next();
  if (first?.kind !== "catalog") {
    throw new Error("the journal does not say what it holds, so nothing can translate it");
  }
  const catalog = catalogOfFrame(first);
  return await translatedSink(specOf(translator), { source: first.source, catalog, say: sayError });
}

async function readInto(sink: ReaderSink, { directory, request }: ReadV2Options): Promise<ReadV2ExitCode> {
  const socketPath = tryTrustedSocket(directory);
  if (socketPath !== undefined) {
    const live = await readFromLiveSocket(socketPath, request, sink);
    if (live !== "fallback") {
      return live;
    }
  }
  return await readFromJournalDisk(directory, request, sink);
}

/** CLI handler for `seatd-pipe --read-v2`, whose arguments `READ_V2_USAGE` lists. */
async function readPipeStreamV2Command(args: readonly string[]): Promise<ReadV2ExitCode> {
  const parsed = parseReadV2Args(args);
  if (parsed === "usage") {
    await sayError(READ_V2_USAGE);
    return EXIT_INCOMPLETE;
  }
  try {
    const sink = await sinkOf(parsed);
    const code = await readInto(sink, parsed);
    await sink.close();
    return code;
  } catch (error: unknown) {
    await sayError(`cannot read journal at ${parsed.directory}: ${errorMessageOf(error)}`);
    return EXIT_FAILED;
  }
}

export { readPipeStreamV2Command };
