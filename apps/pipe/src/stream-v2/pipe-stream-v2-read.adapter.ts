import { encodePipeStreamV2Frame, PipeStreamV2Decoder } from "@seatd/protocol/pipe-stream-v2";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import { openPipeJournalReader } from "../adapters/host-files/pipe-journal-reader.adapter.ts";
import { trustedPipeStreamV2Socket } from "../adapters/host-files/pipe-stream-v2-socket-bind.adapter.ts";
import {
  writeStderrWithBackpressure,
  writeStdoutWithBackpressure,
} from "../pipe/pipe-output-writer.adapter.ts";
import { parseReadV2Args, READ_V2_USAGE, type ReadV2Mode } from "./pipe-stream-v2-args.policy.ts";

/*
 * `seatd-pipe --read-v2 DIR [--after SEQ | --range FROM:TO | --snapshot [SEQ]]`:
 * Connects to the live `stream-v2.sock` when the launcher is running; if the launcher has already exited,
 * seamlessly discovers and reads the durable `journal.ndjson` + `identity.json` directly from disk.
 */

const EXIT_OK = 0;
const EXIT_FAILED = 1;
const EXIT_INCOMPLETE = 2;
const LINE_FEED = 0x0a;
const textEncoder = new TextEncoder();

type ReadV2ExitCode = typeof EXIT_OK | typeof EXIT_FAILED | typeof EXIT_INCOMPLETE;

interface LiveReaderState {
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

function encodeFrames(frames: readonly PipeStreamV2Frame[]): Uint8Array {
  const lines: Uint8Array[] = [];
  for (const frame of frames) {
    const encoded = encodePipeStreamV2Frame(frame);
    if (encoded.ok) {
      lines.push(encoded.value);
    }
  }
  return new Uint8Array(Bun.concatArrayBuffers(lines));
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

async function readFromJournalDisk(directory: string, request: ReadV2Mode): Promise<ReadV2ExitCode> {
  try {
    const { reader, recovery } = openPipeJournalReader(directory);
    const chunks: Uint8Array[] = [];
    let frames: readonly PipeStreamV2Frame[];
    if (request.mode === "range") {
      frames = reader.range(request.fromSeq, request.toSeq);
    } else if (request.mode === "snapshot") {
      const snapshot = reader.snapshotAt(request.seq);
      chunks.push(formatSnapshotLine(snapshot));
      frames = reader.after(snapshot.atSeq);
    } else {
      frames = reader.after(request.cursorSeq);
    }
    const encoded = encodeFrames(frames);
    if (encoded.byteLength > 0) {
      chunks.push(encoded);
    }
    if (chunks.length > 0) {
      await writeStdoutWithBackpressure(new Uint8Array(Bun.concatArrayBuffers(chunks)));
    }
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

function writeOut(socket: Bun.Socket, bytes: Uint8Array, state: LiveReaderState): void {
  socket.pause();
  state.written = state.written
    .then(() => writeStdoutWithBackpressure(bytes))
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
    writeOut(socket, merged.slice(0, newline + 1), state);
    bodyChunk = merged.subarray(newline + 1);
  }
  if (bodyChunk.byteLength === 0) {
    return;
  }
  const pushed = state.decoder.push(bodyChunk);
  const bytes = encodeFrames(pushed.frames);
  if (bytes.byteLength > 0) {
    writeOut(socket, bytes, state);
  }
  if (pushed.failure !== undefined) {
    socket.terminate();
  }
}

async function readFromLiveSocket(
  socketPath: string,
  request: ReadV2Mode,
): Promise<ReadV2ExitCode | "fallback"> {
  const ended = Promise.withResolvers<void>();
  const state: LiveReaderState = {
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

/** CLI handler for `seatd-pipe --read-v2 DIR [--after SEQ | --range FROM:TO | --snapshot [SEQ]]`. */
async function readPipeStreamV2Command(args: readonly string[]): Promise<ReadV2ExitCode> {
  const parsed = parseReadV2Args(args);
  if (parsed === "usage") {
    await sayError(READ_V2_USAGE);
    return EXIT_INCOMPLETE;
  }
  const socketPath = tryTrustedSocket(parsed.directory);
  if (socketPath !== undefined) {
    const live = await readFromLiveSocket(socketPath, parsed.request);
    if (live !== "fallback") {
      return live;
    }
  }
  return await readFromJournalDisk(parsed.directory, parsed.request);
}

export { readPipeStreamV2Command };
