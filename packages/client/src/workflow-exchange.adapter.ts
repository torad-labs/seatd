import { PROGRAM_PREFACE } from "@seatd/protocol/limits";
import type {
  WorkflowCallOptions,
  WorkflowClientErrorCode,
  WorkflowJsonObject,
} from "./workflow-client.types.ts";
import { encodeWorkflowMessage, WorkflowMessageReader } from "./workflow-frames.policy.ts";

const DEFAULT_TIMEOUT_MS = 30_000;

class WorkflowClientError extends Error {
  readonly code: WorkflowClientErrorCode;

  constructor(code: WorkflowClientErrorCode, message: string) {
    super(message);
    this.name = "WorkflowClientError";
    this.code = code;
  }
}

function reasonOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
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

function connectErrorOf(socketPath: string, error: unknown): WorkflowClientError {
  if (
    error instanceof Error &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ECONNREFUSED")
  ) {
    return new WorkflowClientError("connect", `cannot connect to ${socketPath}: ${error.message}`);
  }
  return new WorkflowClientError("connect", reasonOf(error));
}

interface ExchangeState {
  pending: Uint8Array;
  readonly reader: WorkflowMessageReader;
  fail(error: WorkflowClientError): void;
  succeed(value: unknown): void;
}

function socketHandlers(state: ExchangeState): Bun.SocketHandler<undefined> {
  return {
    open(connected: Bun.Socket): void {
      if (!writeRemaining(connected, state)) {
        state.fail(new WorkflowClientError("disconnected", "workflow socket write failed"));
      }
    },
    drain(connected: Bun.Socket): void {
      if (!writeRemaining(connected, state)) {
        state.fail(new WorkflowClientError("disconnected", "workflow socket write failed"));
      }
    },
    data(_connected: Bun.Socket, bytes: Uint8Array): void {
      try {
        const reply = state.reader.read(bytes);
        if (reply !== undefined) {
          state.succeed(reply);
        }
      } catch (error) {
        state.fail(new WorkflowClientError("protocol", reasonOf(error)));
      }
    },
    close(): void {
      state.fail(new WorkflowClientError("disconnected", "workflow service disconnected"));
    },
    error(_connected: Bun.Socket, error: Error): void {
      state.fail(new WorkflowClientError("disconnected", error.message));
    },
  };
}

function programRequest(transport: "mux" | "dedicated", request: WorkflowJsonObject): Uint8Array {
  const frames = encodeWorkflowMessage(request);
  if (transport === "dedicated") {
    return frames;
  }
  const bytes = new Uint8Array(frames.length + 1);
  bytes[0] = PROGRAM_PREFACE;
  bytes.set(frames, 1);
  return bytes;
}

async function exchangeWorkflowFrame(
  socketPath: string,
  request: WorkflowJsonObject,
  options: WorkflowCallOptions = {},
  transport: "mux" | "dedicated" = "mux",
): Promise<unknown> {
  const { signal, timeoutMs = DEFAULT_TIMEOUT_MS } = options;
  if (signal?.aborted === true) {
    throw new WorkflowClientError("aborted", "workflow request aborted");
  }
  const answer = Promise.withResolvers<unknown>();
  let isSettled = false;
  const fail = (error: WorkflowClientError): void => {
    if (!isSettled) {
      isSettled = true;
      answer.reject(error);
    }
  };
  const succeed = (value: unknown): void => {
    if (!isSettled) {
      isSettled = true;
      answer.resolve(value);
    }
  };
  let socket: Bun.Socket | undefined;
  const onAbort = (): void => {
    fail(new WorkflowClientError("aborted", "workflow request aborted"));
    socket?.terminate();
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
    fail(new WorkflowClientError("timeout", "workflow request timed out"));
    socket?.terminate();
  }, timeoutMs);
  try {
    const state: ExchangeState = {
      pending: programRequest(transport, request),
      reader: new WorkflowMessageReader(),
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

export { DEFAULT_TIMEOUT_MS, exchangeWorkflowFrame, WorkflowClientError };
