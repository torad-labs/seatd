import type { JsonRecord } from "./acp.types.ts";
import { parseJsonRecordLine } from "./acp-json.policy.ts";

/*
 * What a product test has read of its launcher (`_acp-product-world.adapter.ts`): every frame written to Desktop,
 * in order, and whoever waits on them. A waiter is asked again at each frame and at each tick of the world, and is
 * failed with the launcher's last words when the launcher ends first: nothing here waits a count of milliseconds
 * for the product to do something.
 */

const STDERR_TAIL = 40;

interface Waiter {
  check(): void;
  fail(reason: Error): void;
}

interface Reading {
  readonly frames: JsonRecord[];
  readonly stderr: string[];
  readonly waiters: Set<Waiter>;
  readonly observers: ((frame: JsonRecord) => void)[];
  isEnded: boolean;
}

/** What is waited for, in words for the failure, and the check that says it has come. */
interface Wait {
  readonly what: string;
  settled(): boolean | Promise<boolean>;
}

/** The frame waited for, in words for the failure; the first frame from `from` on that `wanted` takes. */
interface FrameWait {
  readonly what: string;
  readonly from?: number;
  wanted(frame: JsonRecord): boolean;
}

function newReading(): Reading {
  return { frames: [], stderr: [], waiters: new Set(), observers: [], isEnded: false };
}

/** What the launcher and translator last said on stderr, for a failure's message. */
function saidIn(reading: Reading): string {
  return reading.stderr.slice(-STDERR_TAIL).join("\n");
}

function wake(reading: Reading): void {
  for (const waiter of [...reading.waiters]) {
    waiter.check();
  }
}

/** One line the launcher wrote to Desktop: kept, shown to every observer, then to whoever waits. */
function takeLine(reading: Reading, line: string): void {
  const frame = parseJsonRecordLine(line);
  if (frame !== undefined) {
    reading.frames.push(frame);
    for (const observer of reading.observers) {
      observer(frame);
    }
    wake(reading);
  }
}

/** The launcher has ended: whoever still waits is failed with what it said. */
function endReading(reading: Reading): void {
  reading.isEnded = true;
  for (const waiter of [...reading.waiters]) {
    waiter.fail(new Error(`the launcher ended first; it said:\n${saidIn(reading)}`));
  }
}

/** A waiter that runs `wait.settled` again whenever it is checked, one run at a time, until it holds. */
function waiterOf(reading: Reading, wait: Wait, waited: PromiseWithResolvers<void>): Waiter {
  let isChecking = false;
  let isAskedAgain = false;
  const waiter: Waiter = {
    check: (): void => {
      if (isChecking) {
        isAskedAgain = true;
        return;
      }
      isChecking = true;
      Promise.resolve()
        .then(() => wait.settled())
        .then(
          (isSettled: boolean): void => {
            isChecking = false;
            if (isSettled) {
              reading.waiters.delete(waiter);
              waited.resolve();
            } else if (isAskedAgain) {
              isAskedAgain = false;
              waiter.check();
            }
          },
          (error: unknown): void => {
            reading.waiters.delete(waiter);
            waited.reject(error);
          },
        );
    },
    fail: (reason: Error): void => {
      reading.waiters.delete(waiter);
      waited.reject(new Error(`never saw ${wait.what}: ${reason.message}`));
    },
  };
  return waiter;
}

/** Runs `wait.settled` again at every frame and tick until it holds; fails when the launcher ends first. */
function until(reading: Reading, wait: Wait): Promise<void> {
  const waited = Promise.withResolvers<void>();
  const waiter = waiterOf(reading, wait, waited);
  reading.waiters.add(waiter);
  if (reading.isEnded) {
    waiter.fail(new Error(`the launcher had ended; it said:\n${saidIn(reading)}`));
  } else {
    waiter.check();
  }
  return waited.promise;
}

/** The first frame from `wait.from` on that `wait.wanted` takes, now or when it arrives. */
async function frameOf(reading: Reading, wait: FrameWait): Promise<JsonRecord> {
  let found: JsonRecord | undefined;
  let next = wait.from ?? 0;
  await until(reading, {
    what: wait.what,
    settled: (): boolean => {
      while (found === undefined && next < reading.frames.length) {
        const candidate = reading.frames[next];
        next += 1;
        if (candidate !== undefined && wait.wanted(candidate)) {
          found = candidate;
        }
      }
      return found !== undefined;
    },
  });
  if (found === undefined) {
    throw new Error(`never saw ${wait.what}`);
  }
  return found;
}

/** Reads `stream` to its end, a line at a time. */
async function readLines(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void): Promise<void> {
  const decoder = new TextDecoder();
  let unread = "";
  for await (const chunk of stream) {
    unread += decoder.decode(chunk, { stream: true });
    let end = unread.indexOf("\n");
    while (end >= 0) {
      onLine(unread.slice(0, end));
      unread = unread.slice(end + 1);
      end = unread.indexOf("\n");
    }
  }
  if (unread.length > 0) {
    onLine(unread);
  }
}

export type { FrameWait, Reading, Wait };
export { endReading, frameOf, newReading, readLines, takeLine, until, wake };
