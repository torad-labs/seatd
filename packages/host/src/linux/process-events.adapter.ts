import { closeSync, readdirSync, readlinkSync } from "node:fs";
import type { Following, ProcessEvent, ProcessEvents } from "../process-events.port.ts";
import type { ProcessFacts } from "../process-facts.port.ts";
import { ProcessFollowers } from "../process-followers.ts";
import { codeOf } from "../thrown-error.ts";
import { boundedRead, isIgnorableProcError } from "./proc-root.ts";
import { type ConnectorEvent, connectorEvents, openConnector } from "./process-connector.ts";
import { factOf } from "./stat-line.ts";

/*
 * ProcessEvents on Linux, over the process connector. One listener hears the whole machine, at under a microsecond an
 * event, so a daemon holds one for all its seats. When more happens than its buffer holds the kernel says so
 * (ENOBUFS), and the tree is read again: nobody is left followed who is gone, though one that came and went is missed.
 */

function workDirOf(pid: number): string | undefined {
  try {
    return readlinkSync(`/proc/${pid}/cwd`);
  } catch (error) {
    if (isIgnorableProcError(error)) {
      return undefined;
    }
    throw error;
  }
}

/** Whether thread `thread` of `pid` has not ended. */
function isRunningThread(pid: number, thread: string): boolean {
  try {
    return factOf(Number(thread), boundedRead(`/proc/${pid}/task/${thread}/stat`)).kind === "known";
  } catch (error) {
    if (isIgnorableProcError(error)) {
      return false;
    }
    throw error;
  }
}

/** Whether any thread of `pid` runs, though its own row reads as a zombie's once its first has ended. */
function hasRunningThread(pid: number): boolean {
  try {
    return readdirSync(`/proc/${pid}/task`).some((thread) => isRunningThread(pid, thread));
  } catch (error) {
    if (isIgnorableProcError(error)) {
      return false;
    }
    throw error;
  }
}

/** One socket and the reader on it. */
interface Feed {
  readonly descriptor: number;
  /** What the kernel said next; undefined once the feed is over. */
  next(): Promise<Uint8Array | undefined>;
  cancel(): Promise<void>;
}

/** The reader lets go of the descriptor first: a number closed under it would soon be another file's. */
async function shut({ descriptor, cancel }: Feed): Promise<void> {
  try {
    await cancel();
  } catch (error) {
    // A feed that failed is over already, and says again what it failed with.
    if (codeOf(error) === undefined) {
      throw error;
    }
  } finally {
    closeSync(descriptor);
  }
}

class ConnectorListener implements ProcessEvents {
  readonly coverage = "complete";
  readonly #followers: ProcessFollowers;
  readonly #lost: (reason: string) => void;
  #feed: Feed | undefined;

  constructor(facts: ProcessFacts, lost: (reason: string) => void) {
    this.#followers = new ProcessFollowers(facts, { workDirOf, hasRunningThread });
    this.#lost = lost;
  }

  /** Whether the kernel lets this process listen. */
  open(): boolean {
    const descriptor = openConnector();
    if (descriptor === undefined) {
      return false;
    }
    const reader = Bun.file(descriptor).stream().getReader();
    const feed: Feed = {
      descriptor,
      next: async (): Promise<Uint8Array | undefined> => (await reader.read()).value,
      cancel: (): Promise<void> => reader.cancel(),
    };
    this.#feed = feed;
    this.#listen(feed);
    return true;
  }

  #listen(feed: Feed): void {
    feed.next().then(
      (said) => {
        if (this.#feed !== feed) {
          return;
        }
        if (said === undefined) {
          this.#reopen(feed, "the kernel ended the feed");
          return;
        }
        this.#hear(connectorEvents(said));
        this.#listen(feed);
      },
      (error: unknown) => this.#reopen(feed, codeOf(error) ?? "the feed could not be read"),
    );
  }

  #reopen(feed: Feed, reason: string): void {
    if (this.#feed !== feed) {
      return;
    }
    this.#lost(reason);
    // Heard again first, so what starts while the tree is read is in one or the other.
    if (!this.open()) {
      this.#feed = undefined;
    }
    this.#shut(feed);
    this.#followers.rescan();
  }

  #shut(feed: Feed): void {
    shut(feed).catch((error: unknown) => this.#lost(codeOf(error) ?? "the feed could not be closed"));
  }

  #hear(events: readonly ConnectorEvent[]): void {
    for (const event of events) {
      if (event.kind === "fork") {
        this.#followers.started(event.parent, event.pid);
      } else if (event.kind === "exec") {
        this.#followers.replaced(event.pid);
      } else {
        const { pid, isFirst, code, signal } = event;
        this.#followers.threadEnded(pid, { isFirst, how: { code, signal } });
      }
    }
  }

  follow(root: number, hear: (event: ProcessEvent) => void): Following {
    return this.#followers.follow(root, hear);
  }

  close(): void {
    const feed = this.#feed;
    this.#feed = undefined;
    if (feed !== undefined) {
      this.#shut(feed);
    }
  }
}

/** The machine's process events, or undefined where the kernel gives this process none. `lost` hears of each loss. */
function openLinuxProcessEvents(
  facts: ProcessFacts,
  lost: (reason: string) => void = (): void => undefined,
): ProcessEvents | undefined {
  const listener = new ConnectorListener(facts, lost);
  if (listener.open()) {
    return listener;
  }
  return undefined;
}

export { openLinuxProcessEvents };
