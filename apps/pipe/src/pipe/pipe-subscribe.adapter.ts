import {
  encodePipeEvent,
  type PipeEvent,
  PipeEventDecoder,
  type PipeEventEnd,
} from "@seatd/protocol/pipe-events";
import { trustedPipeEventSocket } from "../adapters/host-files/pipe-events.adapter.ts";
import { writeStderrWithBackpressure, writeStdoutWithBackpressure } from "./pipe-output-writer.adapter.ts";

/*
 * `seatd-pipe --subscribe DIR`: reads the Pipe Events v1 stream of a launcher started with `--events DIR` and
 * writes it to standard output as NDJSON, one validated event a line, until the launcher closes it. The
 * observer only reads: it sends the launcher nothing. A line is written only after the shared decoder has
 * accepted it, and is written again from the decoded fields, so nothing the format does not name passes
 * through. Notes about the stream go to standard error and never quote what the stream carried. It reads
 * only this user's own private directory and socket, so another user cannot pass a stream off as a launcher's.
 *
 * Exit status: 0 for a stream seen whole, from `seq` 1 to the launcher's `closed`. 1 for an invalid stream,
 * a connection that failed or a standard output that could not be written. 2 for a stream that ended before
 * `closed`, a launcher that went away or a line cut short. 3 for a stream that closed but began late, so the
 * events before the first were never seen.
 */

const EXIT_WHOLE = 0;
const EXIT_FAILED = 1;
const EXIT_INCOMPLETE = 2;
const EXIT_LATE = 3;

type ObserverSocket = Bun.Socket<undefined>;

interface Observation {
  readonly decoder: PipeEventDecoder;
  /**
   * The last write to standard output. Reads from the launcher stop while a write is pending and start again
   * when it lands, so a slow reader of standard output holds back the launcher's queue for this connection,
   * not this process's memory: at most one chunk's lines wait here. The chain never rejects.
   */
  written: Promise<void>;
  /** Why the connection or standard output failed, as far as the decoder cannot know. */
  problem: string | undefined;
  /** True once the socket is being closed, so a write that lands later does not read from it again. */
  isStopped: boolean;
}

interface Verdict {
  readonly code: number;
  readonly notes: readonly string[];
}

function reasonOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

/** The events as the lines to print. An accepted event always encodes; if one did not, that is said. */
function linesOf(events: readonly PipeEvent[], observation: Observation): Uint8Array {
  const lines: Uint8Array[] = [];
  for (const event of events) {
    const encoded = encodePipeEvent(event);
    if (encoded.ok) {
      lines.push(encoded.value);
    } else {
      observation.problem ??= `an accepted event could not be written: ${encoded.error.reason}`;
    }
  }
  return new Uint8Array(Bun.concatArrayBuffers(lines));
}

function stop(socket: ObserverSocket, observation: Observation): void {
  observation.isStopped = true;
  socket.terminate();
}

function writeOut(socket: ObserverSocket, bytes: Uint8Array, observation: Observation): void {
  socket.pause();
  observation.written = observation.written
    .then(() => writeStdoutWithBackpressure(bytes))
    .then(() => {
      if (!observation.isStopped) {
        socket.resume();
      }
    })
    .catch((error: unknown) => {
      observation.problem = `cannot write to standard output: ${reasonOf(error)}`;
      stop(socket, observation);
    });
}

function forward(socket: ObserverSocket, chunk: Uint8Array, observation: Observation): void {
  const { events, failure } = observation.decoder.push(chunk);
  const bytes = linesOf(events, observation);
  if (bytes.byteLength > 0) {
    writeOut(socket, bytes, observation);
  }
  // Read through EOF so an invalid suffix cannot pass merely by arriving separately.
  if (failure !== undefined) {
    stop(socket, observation);
  }
}

function verdictOf(problem: string | undefined, end: PipeEventEnd): Verdict {
  const { failure, isClosed, hasIncompleteStream, omittedPrefixCount } = end;
  if (problem !== undefined) {
    return { code: EXIT_FAILED, notes: [problem] };
  }
  if (failure?.kind === "truncated") {
    return { code: EXIT_INCOMPLETE, notes: [`the stream ended inside an event: ${failure.reason}`] };
  }
  if (failure !== undefined) {
    return { code: EXIT_FAILED, notes: [`the stream is invalid (${failure.kind}): ${failure.reason}`] };
  }
  const notes: string[] = [];
  if (omittedPrefixCount > 0) {
    notes.push(`joined late: ${omittedPrefixCount} earlier events were not replayed`);
  }
  if (hasIncompleteStream) {
    notes.push("the launcher could not observe a complete process stream");
    return { code: EXIT_INCOMPLETE, notes };
  }
  if (!isClosed) {
    notes.push("the stream ended before the launcher closed it, so later events may be missing");
    return { code: EXIT_INCOMPLETE, notes };
  }
  if (omittedPrefixCount > 0) {
    return { code: EXIT_LATE, notes };
  }
  return { code: EXIT_WHOLE, notes };
}

function isClosedStderr(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  if (
    "code" in error &&
    (error.code === "EPIPE" ||
      error.code === "EBADF" ||
      error.code === "ECONNRESET" ||
      error.code === "ERR_STREAM_DESTROYED")
  ) {
    return true;
  }
  return error.message === "stderr stream closed" || error.message === "stderr closed before drain";
}

async function say(notes: readonly string[]): Promise<void> {
  if (notes.length === 0) {
    return;
  }
  try {
    await writeStderrWithBackpressure(
      new TextEncoder().encode(notes.map((note) => `seatd-pipe: ${note}\n`).join("")),
    );
  } catch (error: unknown) {
    // When stderr is closed (e.g. `2>&-`), there is nowhere else to print notes; keep the verdict exit code.
    if (isClosedStderr(error)) {
      return;
    }
    throw error;
  }
}

/**
 * Prints the launcher's events to standard output as they arrive and returns the exit status above once the
 * stream ends. `directory` is the folder the launcher was given with `--events`.
 */
export async function subscribeToPipe(directory: string): Promise<number> {
  const observation: Observation = {
    decoder: new PipeEventDecoder(),
    written: Promise.resolve(),
    problem: undefined,
    isStopped: false,
  };
  const ended = Promise.withResolvers<void>();
  let path: string;
  try {
    path = trustedPipeEventSocket(directory);
  } catch (error) {
    await say([`will not read ${directory}: ${reasonOf(error)}`]);
    return EXIT_FAILED;
  }
  try {
    await Bun.connect({
      unix: path,
      socket: {
        binaryType: "uint8array",
        data(socket: ObserverSocket, chunk: Uint8Array): void {
          forward(socket, chunk, observation);
        },
        end(socket: ObserverSocket): void {
          socket.end();
        },
        close(): void {
          observation.isStopped = true;
          ended.resolve();
        },
        error(_socket: ObserverSocket, error: Error): void {
          observation.problem = `the connection failed: ${error.message}`;
        },
      },
    });
  } catch (error) {
    await say([`cannot connect to ${path}: ${reasonOf(error)}`]);
    return EXIT_FAILED;
  }
  await ended.promise;
  await observation.written;
  const verdict = verdictOf(observation.problem, observation.decoder.finish());
  await say(verdict.notes);
  return verdict.code;
}
