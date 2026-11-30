import { createFlockLease } from "../darwin/flock-lease.adapter.ts";
import { type HostPlatform, socketPathBytesOf } from "../host-platform.ts";
import { createAbstractSocketLease } from "../linux/abstract-socket-lease.adapter.ts";
import type { LeaseHolder, LeaseWorld } from "../socket-lease.contract.ts";
import type { SocketLease } from "../socket-lease.port.ts";
import { hasFileAt, IDLE_SOCKET_HANDLER, leaveStaleSocket, testFolder } from "./_socket-files.ts";

/*
 * The world for the lease's suite on Linux and macOS alike: a folder of the test's own, other processes that hold the
 * platform's lease through _lease-holder-child.ts, and sockets left at a path, all ended with the world.
 */

const CHILD = `${import.meta.dir}/_lease-holder-child.ts`;

interface Said {
  readonly isHeld: boolean;
  readonly child?: number;
  readonly detail?: string;
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = errorCodeOf(error);
    if (code === "ESRCH") {
      return false;
    }
    if (code === "EPERM") {
      return true;
    }
    throw error;
  }
}

/** Starts another process holding the lease, and reads its one line once it holds it. */
async function holderOf(
  path: string,
  options: LeaseWorldOptions & { readonly hasChild: boolean; readonly started: number[] },
): Promise<LeaseHolder> {
  let withChild = "";
  if (options.hasChild) {
    withChild = "with-child";
  }
  const argv = [process.execPath, CHILD, options.platform, path, JSON.stringify(options.prefixes), withChild];
  const child = Bun.spawn(argv, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
  });
  options.started.push(child.pid);
  const reader = child.stdout.getReader();
  const first = await reader.read();
  reader.releaseLock();
  const said: Said = JSON.parse(new TextDecoder().decode(first.value ?? new Uint8Array()));
  if (!said.isHeld) {
    throw new Error(`the holder could not take ${path}: ${said.detail}`);
  }
  if (said.child !== undefined) {
    options.started.push(said.child);
  }
  return {
    kill: async (): Promise<void> => {
      child.kill("SIGKILL");
      await child.exited;
    },
    isChildAlive: (): Promise<boolean> => Promise.resolve(said.child !== undefined && isAlive(said.child)),
  };
}

function leaseOf(options: LeaseWorldOptions): SocketLease {
  if (options.platform === "darwin") {
    return createFlockLease();
  }
  return createAbstractSocketLease({ prefixes: options.prefixes });
}

/** Which lease the world's processes take: the platform's, and on Linux the names `prefixes` give. */
export interface LeaseWorldOptions {
  readonly platform: HostPlatform;
  readonly prefixes: readonly string[];
}

export function leaseWorld(options: LeaseWorldOptions): LeaseWorld {
  const folder = testFolder("lease");
  const started: number[] = [];
  const listeners: { stop(): void }[] = [];
  return {
    limitBytes: socketPathBytesOf(options.platform),
    lease: (): SocketLease => leaseOf(options),
    path: (name: string): Promise<string> => folder.path(name),
    holder: (path: string, asked: { readonly hasChild: boolean }): Promise<LeaseHolder> =>
      holderOf(path, { ...options, hasChild: asked.hasChild, started }),
    leave: async (path: string, file: "listening" | "stale"): Promise<() => void> => {
      if (file === "stale") {
        await leaveStaleSocket(path);
        return (): void => undefined;
      }
      const listener = Bun.listen({ unix: path, socket: IDLE_SOCKET_HANDLER });
      listeners.push(listener);
      return (): void => listener.stop();
    },
    hasFileAt,
    end: async (): Promise<void> => {
      for (const listener of listeners) {
        listener.stop();
      }
      for (const pid of started.filter(isAlive)) {
        process.kill(pid, "SIGKILL");
      }
      await folder.remove();
    },
  };
}
