import { closeSync } from "node:fs";
import type { Following, ProcessEvent, ProcessEvents } from "../process-events.port.ts";
import type { ProcessFacts } from "../process-facts.port.ts";
import { ProcessFollowers } from "../process-followers.ts";
import { keventAdd, keventRead, kqueue } from "./libsystem.ts";
import { followChange, KEVENT_BYTES, type ProcessNotes, processNotes } from "./process-kevents.ts";
import { workDirOf } from "./work-dir.ts";

/*
 * ProcessEvents on macOS, over one kqueue for the daemon. The kernel keeps what happened until it is read, so reading
 * it this often loses no end of a process and no fork, but a child that came and went in between is never named:
 * `partial`.
 */

const READ_MS = 50;
const ROOM = 256;

class KqueueListener implements ProcessEvents {
  readonly coverage = "partial";
  readonly #queue: number;
  readonly #followers: ProcessFollowers;
  readonly #asked = new Set<number>();
  readonly #buffer = new Uint8Array(ROOM * KEVENT_BYTES);
  readonly #timer: Timer;

  constructor(queue: number, facts: ProcessFacts) {
    this.#queue = queue;
    this.#followers = new ProcessFollowers(facts, workDirOf);
    this.#timer = setInterval(() => this.#read(), READ_MS);
    this.#timer.unref();
  }

  #read(): void {
    const read = keventRead(this.#queue, { into: this.#buffer, room: ROOM });
    if (!read.ok) {
      throw new Error(`kevent failed with errno ${read.error}`);
    }
    for (const notes of processNotes(this.#buffer, read.value)) {
      this.#hear(notes);
    }
    if (read.value === ROOM) {
      this.#read();
    }
  }

  /** What one process did, in the only order it can have: its children are looked for before its end is told. */
  #hear({ pid, hasForked, isReplaced, hasExited }: ProcessNotes): void {
    if (hasForked) {
      this.#look(pid);
    }
    if (isReplaced) {
      this.#followers.replaced(pid);
    }
    if (hasExited) {
      this.#asked.delete(pid);
      this.#followers.exited(pid, { code: null, signal: null });
    }
  }

  /** Follows what is below `pid`, and again whatever a new one started before the kernel was asked about it. */
  #look(pid: number): void {
    this.#followers.scan(pid);
    // Asking about one looks below it again, and what that finds has to be asked about too.
    let unasked = this.#unasked();
    while (unasked.length > 0) {
      for (const next of unasked) {
        this.#ask(next);
      }
      unasked = this.#unasked();
    }
  }

  #unasked(): readonly number[] {
    return this.#followers.pids.filter((pid) => !this.#asked.has(pid));
  }

  #ask(pid: number): void {
    if (keventAdd(this.#queue, followChange(pid)).ok) {
      this.#asked.add(pid);
      this.#followers.scan(pid);
    } else {
      this.#followers.exited(pid, { code: null, signal: null });
    }
  }

  follow(root: number, hear: (event: ProcessEvent) => void): Following {
    const { isWhole, stop: stopFollowing } = this.#followers.follow(root, hear);
    this.#look(root);
    const stop = (): void => {
      stopFollowing();
      // The kernel goes on telling of them until they end, which nobody hears.
      for (const pid of this.#asked) {
        if (!this.#followers.isFollowed(pid)) {
          this.#asked.delete(pid);
        }
      }
    };
    return { isWhole, stop };
  }

  close(): void {
    clearInterval(this.#timer);
    closeSync(this.#queue);
  }
}

/** One queue for every process followed, or undefined where the kernel gives none. */
function openDarwinProcessEvents(facts: ProcessFacts): ProcessEvents | undefined {
  const queue = kqueue();
  if (queue.ok) {
    return new KqueueListener(queue.value, facts);
  }
  return undefined;
}

export { openDarwinProcessEvents };
