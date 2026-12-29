import type { JsonValue } from "@seatd/protocol/json-value.types";
import { FRAME_HEADER_BYTES, MAX_FRAME_BYTES, PROGRAM_PREFACE } from "@seatd/protocol/limits";
import { messageOf } from "@seatd/protocol/thrown-error";
import type { ProgramCallOptions, ProgramClientErrorCode } from "./program-client.types.ts";
import { encodeProgramMessage, ProgramMessageReader } from "./program-frames.policy.ts";

const DEFAULT_TIMEOUT_MS = 30_000;
const PREFACE_BYTES = 1;

class ProgramClientError extends Error {
  readonly code: ProgramClientErrorCode;

  constructor(code: ProgramClientErrorCode, message: string) {
    super(message);
    this.name = "ProgramClientError";
    this.code = code;
  }
}

function writeRemaining(socket: Bun.Socket, state: { pending: Uint8Array }): boolean {
  if (state.pending.byteLength === 0) {
    return true;
  }
  const written = socket.write(state.pending);
  if (written < 0) {
    socket.terminate();
    return false;
  }
  state.pending = state.pending.subarray(written);
  return true;
}

function connectErrorOf(socketPath: string, error: unknown): ProgramClientError {
  if (
    error instanceof Error &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ECONNREFUSED")
  ) {
    return new ProgramClientError("connect", `cannot connect to ${socketPath}: ${error.message}`);
  }
  return new ProgramClientError("connect", messageOf(error));
}

interface ExchangeState {
  pending: Uint8Array;
  readonly reader: ProgramMessageReader;
  readonly disconnected: ProgramClientError;
  fail(error: ProgramClientError): void;
  succeed(value: JsonValue): void;
}

function socketHandlers(state: ExchangeState): Bun.SocketHandler<undefined> {
  const flush = (connected: Bun.Socket): void => {
    if (!writeRemaining(connected, state)) {
      state.fail(new ProgramClientError("disconnected", "workflow socket write failed"));
    }
  };
  return {
    open: flush,
    drain: flush,
    data(_connected: Bun.Socket, bytes: Uint8Array): void {
      try {
        const reply = state.reader.read(bytes);
        if (reply !== undefined) {
          state.succeed(reply);
        }
      } catch (error) {
        state.fail(new ProgramClientError("protocol", messageOf(error)));
      }
    },
    end(): void {
      state.fail(state.disconnected);
    },
    close(): void {
      state.fail(state.disconnected);
    },
    error(_connected: Bun.Socket, error: Error): void {
      state.fail(new ProgramClientError("disconnected", error.message));
    },
  };
}

function programRequest(request: unknown): Uint8Array {
  const frames = encodeProgramMessage(request);
  const bytes = new Uint8Array(PREFACE_BYTES + frames.length);
  bytes[0] = PROGRAM_PREFACE;
  bytes.set(frames, PREFACE_BYTES);
  return bytes;
}

async function exchangeProgramFrame(
  socketPath: string,
  request: unknown,
  options: ProgramCallOptions = {},
): Promise<JsonValue> {
  const { signal, timeoutMs = DEFAULT_TIMEOUT_MS } = options;
  if (signal?.aborted === true) {
    throw new ProgramClientError("aborted", "workflow request aborted");
  }
  const answer = Promise.withResolvers<JsonValue>();
  let isSettled = false;
  const fail = (error: ProgramClientError): void => {
    if (!isSettled) {
      isSettled = true;
      answer.reject(error);
    }
  };
  const succeed = (value: JsonValue): void => {
    if (!isSettled) {
      isSettled = true;
      answer.resolve(value);
    }
  };
  let socket: Bun.Socket | undefined;
  const onAbort = (): void => {
    fail(new ProgramClientError("aborted", "workflow request aborted"));
    socket?.terminate();
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
    fail(new ProgramClientError("timeout", "workflow request timed out"));
    socket?.terminate();
  }, timeoutMs);
  try {
    const pending = programRequest(request);
    let reason = "workflow service disconnected";
    if (pending.byteLength > MAX_FRAME_BYTES + FRAME_HEADER_BYTES + PREFACE_BYTES) {
      reason +=
        " during a multi-frame request; delivery is unknown. A compatible daemon accepts multiple frames. Use seatd inspect ID to reconcile the original operation.";
    }
    const state: ExchangeState = {
      pending,
      disconnected: new ProgramClientError("disconnected", reason),
      reader: new ProgramMessageReader(),
      fail,
      succeed,
    };
    void Bun.connect({ unix: socketPath, socket: socketHandlers(state) }).then(
      (connected) => {
        if (isSettled) {
          connected.terminate();
        } else {
          socket = connected;
        }
      },
      (error: unknown) => {
        fail(connectErrorOf(socketPath, error));
      },
    );
    return await answer.promise;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    socket?.terminate();
  }
}

export { DEFAULT_TIMEOUT_MS, exchangeProgramFrame, ProgramClientError };
