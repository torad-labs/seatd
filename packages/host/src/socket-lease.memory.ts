import { socketPathBytesOf } from "./host-platform.ts";
import { err, ok, type Result } from "./result.ts";
import type { HeldLease, LeaseRefused, SocketLease } from "./socket-lease.port.ts";

/** What sits at a path in the memory host: a socket someone answers on, or one nobody does. */
export type MemorySocketFile = "listening" | "stale";

/**
 * One host's leases and socket files in memory. Every process given the same instance contends for the lease as two
 * processes on one machine do; a process's death is its lease's release.
 */
export interface SocketLeaseMemory extends SocketLease {
  isHeld(socketPath: string): boolean;
  /** Leaves a socket file at the path, as a listener does, and answers how to take it away. */
  place(socketPath: string, file: MemorySocketFile): () => void;
  fileAt(socketPath: string): MemorySocketFile | undefined;
}

export interface SocketLeaseMemoryOptions {
  /** The longest path the memory host binds, in bytes. Absent, Linux's 107. */
  readonly limitBytes?: number | undefined;
}

export function createSocketLeaseMemory(options: SocketLeaseMemoryOptions = {}): SocketLeaseMemory {
  const held = new Set<string>();
  const files = new Map<string, MemorySocketFile>();
  const limitBytes = options.limitBytes ?? socketPathBytesOf("linux");

  function refusalOf(socketPath: string): LeaseRefused | undefined {
    const bytes = new TextEncoder().encode(socketPath).byteLength;
    if (bytes > limitBytes) {
      return {
        reason: "tooLong",
        detail: `the socket path ${socketPath} is ${bytes} bytes, past ${limitBytes}`,
      };
    }
    if (held.has(socketPath)) {
      return { reason: "held", detail: `another process holds the lease for ${socketPath}` };
    }
    if (files.get(socketPath) === "listening") {
      return {
        reason: "livePeer",
        detail: `a live program that is not seatd answers at ${socketPath}, without seatd's lease for it; nothing was removed`,
      };
    }
    return undefined;
  }

  function acquire(socketPath: string): Promise<Result<HeldLease, LeaseRefused>> {
    const refusal = refusalOf(socketPath);
    if (refusal !== undefined) {
      return Promise.resolve(err(refusal));
    }
    held.add(socketPath);
    files.delete(socketPath);
    let isReleased = false;
    function release(): Promise<void> {
      if (!isReleased) {
        isReleased = true;
        held.delete(socketPath);
      }
      return Promise.resolve();
    }
    return Promise.resolve(ok({ [Symbol.asyncDispose]: release }));
  }

  return {
    acquire,
    isHeld: (socketPath: string): boolean => held.has(socketPath),
    place: (socketPath: string, file: MemorySocketFile): (() => void) => {
      files.set(socketPath, file);
      return (): void => {
        files.delete(socketPath);
      };
    },
    fileAt: (socketPath: string): MemorySocketFile | undefined => files.get(socketPath),
  };
}
