import {
  type BrokerChannel,
  type ConfinedProcess,
  type ConfinementAvailability,
  type ConfinementBackend,
  type ConfinementLaunchSpec,
  validateConfinementSpec,
} from "./confinement.port.ts";

const DEFAULT_HOST_FD = 10;
const DEFAULT_CHILD_FD = 3;
const INITIAL_PID = 40_000;
const encoder = new TextEncoder();

interface MemoryBrokerEndpoint {
  read(maxBytes?: number): Promise<Uint8Array | null>;
  write(chunk: Uint8Array | string): Promise<void>;
  close(): void;
  readonly isClosed: boolean;
}

class Queue {
  private readonly chunks: Uint8Array[] = [];
  private readonly waiters: Array<(chunk: Uint8Array | null) => void> = [];
  private state: "open" | "closed" = "open";

  get isClosed(): boolean {
    return this.state === "closed";
  }

  push(chunk: Uint8Array): void {
    if (this.state === "closed") {
      throw new Error("Broker channel is closed");
    }
    const waiter = this.waiters.shift();
    if (waiter !== undefined) {
      waiter(chunk);
      return;
    }
    this.chunks.push(chunk);
  }

  shift(maxBytes?: number): Promise<Uint8Array | null> {
    const next = this.chunks.shift();
    if (next !== undefined) {
      return Promise.resolve(this.take(next, maxBytes));
    }
    if (this.state === "closed") {
      return Promise.resolve(null);
    }
    const deferred = Promise.withResolvers<Uint8Array | null>();
    this.waiters.push((chunk: Uint8Array | null): void => {
      if (chunk === null) {
        deferred.resolve(null);
        return;
      }
      deferred.resolve(this.take(chunk, maxBytes));
    });
    return deferred.promise;
  }

  close(): void {
    if (this.state === "closed") {
      return;
    }
    this.state = "closed";
    while (this.waiters.length > 0) {
      this.waiters.shift()?.(null);
    }
  }

  private take(chunk: Uint8Array, maxBytes?: number): Uint8Array {
    if (maxBytes !== undefined && chunk.byteLength > maxBytes) {
      this.chunks.unshift(chunk.subarray(maxBytes));
      return chunk.subarray(0, maxBytes);
    }
    return chunk;
  }
}

function toBytes(chunk: Uint8Array | string): Uint8Array {
  if (typeof chunk === "string") {
    return encoder.encode(chunk);
  }
  return chunk;
}

/** Creates an in-memory bidirectional socketpair for unit tests. */
function createMemoryBrokerPair(fds: { readonly hostFd?: number; readonly childFd?: number } = {}): {
  readonly host: BrokerChannel;
  readonly child: MemoryBrokerEndpoint;
} {
  const hostToChild = new Queue();
  const childToHost = new Queue();
  const hostFd = fds.hostFd ?? DEFAULT_HOST_FD;
  const childFd = fds.childFd ?? DEFAULT_CHILD_FD;
  let closed = false;

  const closeBoth = (): void => {
    if (closed) {
      return;
    }
    closed = true;
    hostToChild.close();
    childToHost.close();
  };

  const host: BrokerChannel = {
    hostFd,
    childFd,
    get isClosed(): boolean {
      return closed;
    },
    read: (maxBytes?: number): Promise<Uint8Array | null> => childToHost.shift(maxBytes),
    write: (chunk: Uint8Array | string): Promise<void> => {
      if (closed) {
        return Promise.reject(new Error("Broker channel is closed"));
      }
      hostToChild.push(toBytes(chunk));
      return Promise.resolve();
    },
    close: closeBoth,
  };

  const child: MemoryBrokerEndpoint = {
    get isClosed(): boolean {
      return closed;
    },
    read: (maxBytes?: number): Promise<Uint8Array | null> => hostToChild.shift(maxBytes),
    write: (chunk: Uint8Array | string): Promise<void> => {
      if (closed) {
        return Promise.reject(new Error("Broker channel is closed"));
      }
      childToHost.push(toBytes(chunk));
      return Promise.resolve();
    },
    close: closeBoth,
  };

  return { host, child };
}

interface MemoryConfinementRun {
  readonly spec: ConfinementLaunchSpec;
  readonly denied: readonly string[];
  readonly broker?: MemoryBrokerEndpoint;
  readonly signal: AbortSignal;
  writeStdout(chunk: Uint8Array | string): void;
  writeStderr(chunk: Uint8Array | string): void;
}

interface MemoryConfinementOptions {
  readonly availability?: ConfinementAvailability;
  run?(context: MemoryConfinementRun): Promise<number>;
}

interface StreamPair {
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  writeStdout(chunk: Uint8Array | string): void;
  writeStderr(chunk: Uint8Array | string): void;
  close(): void;
}

function createStreamPair(): StreamPair {
  let stdoutController: ReadableStreamDefaultController<Uint8Array> | undefined;
  let stderrController: ReadableStreamDefaultController<Uint8Array> | undefined;
  let closed = false;

  const stdout = new ReadableStream<Uint8Array>({
    start(streamController: ReadableStreamDefaultController<Uint8Array>): void {
      stdoutController = streamController;
    },
  });
  const stderr = new ReadableStream<Uint8Array>({
    start(streamController: ReadableStreamDefaultController<Uint8Array>): void {
      stderrController = streamController;
    },
  });

  return {
    stdout,
    stderr,
    writeStdout(chunk: Uint8Array | string): void {
      if (!closed) {
        stdoutController?.enqueue(toBytes(chunk));
      }
    },
    writeStderr(chunk: Uint8Array | string): void {
      if (!closed) {
        stderrController?.enqueue(toBytes(chunk));
      }
    },
    close(): void {
      if (closed) {
        return;
      }
      closed = true;
      stdoutController?.close();
      stderrController?.close();
    },
  };
}

function spawnMemoryProcess(
  spec: ConfinementLaunchSpec,
  options: {
    readonly pid: number;
    readonly backend: ConfinementAvailability & { readonly available: true };
    readonly denied: readonly string[];
    readonly run: MemoryConfinementOptions["run"];
  },
): ConfinedProcess {
  const controller = new AbortController();
  let pair: { readonly host: BrokerChannel; readonly child: MemoryBrokerEndpoint } | undefined;
  if (spec.shouldAttachBroker === true) {
    pair = createMemoryBrokerPair();
  }
  const streams = createStreamPair();
  const context: MemoryConfinementRun = {
    spec,
    denied: options.denied,
    ...(pair !== undefined && { broker: pair.child }),
    signal: controller.signal,
    writeStdout: streams.writeStdout,
    writeStderr: streams.writeStderr,
  };
  const runner = options.run ?? ((): Promise<number> => Promise.resolve(0));
  const exited = Promise.resolve()
    .then(() => runner(context))
    .catch((error: unknown): number => {
      if (error instanceof Error) {
        streams.writeStderr(error.message);
      } else {
        streams.writeStderr(String(error));
      }
      return 1;
    })
    .finally(() => {
      pair?.child.close();
      streams.close();
    });

  return {
    pid: options.pid,
    backend: options.backend.backend,
    ...(pair !== undefined && { broker: pair.host }),
    stdout: streams.stdout,
    stderr: streams.stderr,
    exited,
    kill(): void {
      controller.abort();
      pair?.host.close();
    },
  };
}

/** In-memory ConfinementBackend for deterministic unit tests without OS I/O. */
function createMemoryConfinement(options: MemoryConfinementOptions = {}): ConfinementBackend {
  const availability: ConfinementAvailability = options.availability ?? {
    available: true,
    backend: "memory",
  };
  let nextPid = INITIAL_PID;

  return {
    preflight(): Promise<ConfinementAvailability> {
      return Promise.resolve(availability);
    },

    spawn(spec: ConfinementLaunchSpec): Promise<ConfinedProcess> {
      if (!availability.available) {
        return Promise.reject(new Error(`confinement_unavailable: ${availability.reason}`));
      }
      let denied: readonly string[];
      try {
        ({ denied } = validateConfinementSpec(spec));
      } catch (error) {
        return Promise.reject(error);
      }
      const pid = nextPid;
      nextPid += 1;
      return Promise.resolve(
        spawnMemoryProcess(spec, { pid, backend: availability, denied, run: options.run }),
      );
    },
  };
}

export type { MemoryBrokerEndpoint, MemoryConfinementOptions, MemoryConfinementRun };
export { createMemoryBrokerPair, createMemoryConfinement };
