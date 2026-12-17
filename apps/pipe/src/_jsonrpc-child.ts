import { isJsonRecord, numberField, stringField } from "./acp/acp-json.policy.ts";
import type { JsonRecord, JsonValue } from "./acp/acp-json.types.ts";

/*
 * The child process at the far end of a JSON-RPC stdio channel, faked at the pipe: what the channel writes reaches
 * the child only when its reader drains, and the child prints, closes its stdin and exits when a test says so. It
 * fails a write to a stdin it closed the way Bun's FileSink does, with EPIPE thrown from the flush.
 */

const EPIPE_MESSAGE = "EPIPE: broken pipe, write";

type ChildSignal = NodeJS.Signals | number;
type Chunk = string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer;

/** How the child leaves: alone, or with something it started still holding its stdout open. */
interface ChildExit {
  readonly isStdoutHeldOpen: boolean;
}

interface ChildStdin {
  write(chunk: Chunk): number;
  flush(): number | Promise<number>;
  end(): number;
}

interface JsonRpcChild {
  readonly stdin: ChildStdin;
  readonly stdout: ReadableStream<Uint8Array<ArrayBuffer>>;
  readonly stderr: ReadableStream<Uint8Array<ArrayBuffer>>;
  readonly exited: Promise<number>;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  kill(signal?: ChildSignal): void;
  /** Every frame the child has read from its stdin, in the order it read them. */
  received(): readonly JsonRecord[];
  /** The id of the one request the child read with this method. */
  idOf(method: string): number;
  /** Writes text to the child's stdout as it is, so a frame may be split or several may share one read. */
  printText(text: string): void;
  print(frame: JsonRecord): void;
  /** Prints the reply to the one request the child read with this method. */
  answer(method: string, result: JsonValue): void;
  /** From now on the child reads nothing until it drains: every flush waits. */
  readSlowly(): void;
  /** Reads everything written so far and reads promptly from then on. */
  drain(): void;
  /** Closes the child's end of stdin: a waiting flush and every later one fail with EPIPE. */
  closeStdin(): void;
  exit(how: ChildExit): void;
  /** Whether the channel has stopped the child, by signal or by its own close. */
  isStopped(): boolean;
  /** Stops the child as a close does: it exits and its stdout ends. */
  stop(): void;
}

/** The child's side of its stdin: what is written and not yet read, what it has read, and who waits on a flush. */
interface StdinSide {
  unread: Uint8Array[];
  readText: string;
  waitingFlushes: PromiseWithResolvers<number>[];
  isReadingSlowly: boolean;
  isClosed: boolean;
}

interface StdoutSide {
  controller: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>> | undefined;
  isClosed: boolean;
}

function pipeClosedError(): Error {
  return Object.assign(new Error(EPIPE_MESSAGE), { code: "EPIPE" });
}

function bytesOf(chunk: Chunk): Uint8Array {
  if (typeof chunk === "string") {
    return new TextEncoder().encode(chunk);
  }
  if (ArrayBuffer.isView(chunk)) {
    return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  return new Uint8Array(chunk);
}

function framesOf(text: string): JsonRecord[] {
  return text
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line): unknown => JSON.parse(line))
    .filter(isJsonRecord);
}

function readUnread(side: StdinSide): number {
  const decoder = new TextDecoder();
  let count = 0;
  for (const bytes of side.unread) {
    side.readText += decoder.decode(bytes);
    count += bytes.byteLength;
  }
  side.unread = [];
  return count;
}

function settleFlushes(side: StdinSide, settle: (flush: PromiseWithResolvers<number>) => void): void {
  const waiting = side.waitingFlushes;
  side.waitingFlushes = [];
  for (const flush of waiting) {
    settle(flush);
  }
}

function stdinOf(side: StdinSide): ChildStdin {
  return {
    write: (chunk: Chunk): number => {
      const bytes = bytesOf(chunk);
      side.unread.push(bytes);
      return bytes.byteLength;
    },
    flush: (): number | Promise<number> => {
      if (side.isClosed) {
        side.unread = [];
        throw pipeClosedError();
      }
      if (side.isReadingSlowly) {
        const waiting = Promise.withResolvers<number>();
        side.waitingFlushes.push(waiting);
        return waiting.promise;
      }
      return readUnread(side);
    },
    end: (): number => 0,
  };
}

function printTo(side: StdoutSide, bytes: Uint8Array<ArrayBuffer>): void {
  if (!side.isClosed) {
    side.controller?.enqueue(bytes);
  }
}

function closeStdoutOf(side: StdoutSide): void {
  if (!side.isClosed) {
    side.isClosed = true;
    side.controller?.close();
  }
}

function idIn(frames: readonly JsonRecord[], method: string): number {
  const id = numberField(
    frames.find((frame) => stringField(frame, "method") === method),
    "id",
  );
  if (id === undefined) {
    throw new Error(`the child read no request "${method}"`);
  }
  return id;
}

/** What a test sees of the child's stdin, and how it makes the child read slowly, drain or close it. */
function stdinControlsOf(
  side: StdinSide,
): Pick<JsonRpcChild, "received" | "idOf" | "readSlowly" | "drain" | "closeStdin"> {
  return {
    received: (): readonly JsonRecord[] => framesOf(side.readText),
    idOf: (method: string): number => idIn(framesOf(side.readText), method),
    readSlowly: (): void => {
      side.isReadingSlowly = true;
    },
    drain: (): void => {
      side.isReadingSlowly = false;
      const count = readUnread(side);
      settleFlushes(side, (flush) => flush.resolve(count));
    },
    closeStdin: (): void => {
      side.isClosed = true;
      side.unread = [];
      settleFlushes(side, (flush) => flush.reject(pipeClosedError()));
    },
  };
}

function createJsonRpcChild(): JsonRpcChild {
  const encoder = new TextEncoder();
  const exited = Promise.withResolvers<number>();
  const stdinSide: StdinSide = {
    unread: [],
    readText: "",
    waitingFlushes: [],
    isReadingSlowly: false,
    isClosed: false,
  };
  const stdoutSide: StdoutSide = { controller: undefined, isClosed: false };
  const life: { exitCode: number | null; isStopped: boolean } = { exitCode: null, isStopped: false };
  const exit = (how: ChildExit): void => {
    if (life.exitCode === null) {
      life.exitCode = 0;
      exited.resolve(0);
    }
    if (!how.isStdoutHeldOpen) {
      closeStdoutOf(stdoutSide);
    }
  };
  const stop = (): void => {
    life.isStopped = true;
    exit({ isStdoutHeldOpen: false });
  };
  return {
    stdin: stdinOf(stdinSide),
    stdout: new ReadableStream<Uint8Array<ArrayBuffer>>({
      start: (controller: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>>): void => {
        stdoutSide.controller = controller;
      },
    }),
    stderr: new ReadableStream<Uint8Array<ArrayBuffer>>({
      start: (controller: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>>): void =>
        controller.close(),
    }),
    exited: exited.promise,
    get exitCode(): number | null {
      return life.exitCode;
    },
    signalCode: null,
    kill: (signal?: ChildSignal): void => {
      if (signal === undefined || signal === "SIGTERM" || signal === "SIGKILL") {
        stop();
      }
    },
    ...stdinControlsOf(stdinSide),
    printText: (text: string): void => printTo(stdoutSide, encoder.encode(text)),
    print: (frame: JsonRecord): void => printTo(stdoutSide, encoder.encode(`${JSON.stringify(frame)}\n`)),
    answer: (method: string, result: JsonValue): void =>
      printTo(
        stdoutSide,
        encoder.encode(
          `${JSON.stringify({ jsonrpc: "2.0", id: idIn(framesOf(stdinSide.readText), method), result })}\n`,
        ),
      ),
    exit,
    isStopped: (): boolean => life.isStopped,
    stop,
  };
}

export type { JsonRpcChild };
export { createJsonRpcChild };
