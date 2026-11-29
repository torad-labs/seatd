import { type LeaseHolder, type LeaseWorld, socketLeaseContract } from "./socket-lease.contract.ts";
import { createSocketLeaseMemory } from "./socket-lease.memory.ts";

/** The longest path the memory host binds, shorter than Linux's so the suite states the limit is the host's. */
const LIMIT_BYTES = 64;

/** One host in memory: every process is a lease over the same instance, and a death is a release. */
function memoryWorld(): LeaseWorld {
  const host = createSocketLeaseMemory({ limitBytes: LIMIT_BYTES });
  return {
    limitBytes: LIMIT_BYTES,
    lease: () => host,
    path: (name: string): Promise<string> => Promise.resolve(`/world/${name}`),
    holder: async (path: string, options: { readonly hasChild: boolean }): Promise<LeaseHolder> => {
      const held = await host.acquire(path);
      if (!held.ok) {
        throw new Error(`the world's holder could not take ${path}: ${held.error.detail}`);
      }
      // A child in memory holds nothing of its parent's, so it outlives it holding nothing.
      const isChildAlive = options.hasChild;
      return {
        kill: async (): Promise<void> => {
          await held.value[Symbol.asyncDispose]();
        },
        isChildAlive: (): Promise<boolean> => Promise.resolve(isChildAlive),
      };
    },
    leave: (path: string, file: "listening" | "stale"): Promise<() => void> =>
      Promise.resolve(host.place(path, file)),
    hasFileAt: (path: string): Promise<boolean> => Promise.resolve(host.fileAt(path) !== undefined),
    end: (): Promise<void> => Promise.resolve(),
  };
}

socketLeaseContract("in memory", memoryWorld);
