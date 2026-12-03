import { describeError } from "./pipe-relay-framing.policy.ts";

/*
 * The launcher's writes to its own standard output, one after another. A write that is still under way holds the
 * ones behind it, so bytes reach Claude Desktop in the order they were given, and once a write fails the rest are
 * dropped: Desktop is gone, and the failure is said once.
 */

interface StdoutQueue {
  /** Writes `bytes` after everything given before them. */
  write(bytes: Uint8Array): void;
  /** Resolves when everything given so far has been written. */
  done(): Promise<void>;
}

interface QueueState {
  chain: Promise<void>;
  pending: number;
  hasFailed: boolean;
}

function createStdoutQueue(
  writeStdout: (bytes: Uint8Array) => void | Promise<void>,
  onError: ((line: string) => void) | undefined,
): StdoutQueue {
  const state: QueueState = { chain: Promise.resolve(), pending: 0, hasFailed: false };
  const fail = (error: unknown): void => {
    state.hasFailed = true;
    onError?.(`seatd-pipe: stdout write failed: ${describeError(error)}`);
  };
  const run = (bytes: Uint8Array): void | Promise<void> => {
    if (state.hasFailed) {
      return;
    }
    try {
      return writeStdout(bytes)?.catch(fail);
    } catch (error: unknown) {
      fail(error);
    }
  };
  const settle = (): void => {
    state.pending -= 1;
  };
  return {
    write: (bytes: Uint8Array): void => {
      if (bytes.length === 0 || state.hasFailed) {
        return;
      }
      if (state.pending === 0) {
        const under = run(bytes);
        if (under === undefined) {
          return;
        }
        state.pending = 1;
        state.chain = under.finally(settle);
        return;
      }
      state.pending += 1;
      state.chain = state.chain.then(() => run(bytes)).finally(settle);
    },
    done: (): Promise<void> => state.chain,
  };
}

export type { StdoutQueue };
export { createStdoutQueue };
