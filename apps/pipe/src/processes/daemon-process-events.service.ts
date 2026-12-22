import type { Following, ProcessEvent, ProcessEvents } from "@seatd/host/process-events.port";
import type { ProcessEventsReply, ProcessEventsRequest, ToldProcess } from "@seatd/protocol/process-events";
import { type LoopStep, runUntilDone } from "../pipe/pipe-stream-drain.service.ts";
import type { PipeTimer } from "../pipe/pipe-timer.service.ts";
import { FollowedTree } from "./followed-tree.service.ts";

/*
 * What runs below this launcher, as the daemon tells it (`processEvents`). The daemon follows the launcher itself from
 * before it starts its program, so nothing the program does is too early to be told of.
 */

/** Between two questions, so a busy build is told in batches and not one connection for each process. */
const PAUSE_MS = 250;
/** After an answer that did not come, as while the daemon restarts. */
const RETRY_MS = 1000;

/** What is kept to tell somebody who follows a process a moment after it began. */
const KEPT = 4096;

/** Asks once and waits for news; undefined when no answer came. */
type Ask = (request: ProcessEventsRequest) => Promise<ProcessEventsReply | undefined>;

type Hear = (event: ProcessEvent) => void;

interface Known {
  readonly parent: number;
  readonly command: string | null;
  readonly workDir: string | null;
}

class DaemonProcessEvents implements ProcessEvents {
  readonly coverage: ProcessEvents["coverage"];
  readonly #ask: Ask;
  readonly #root: number;
  readonly #timer: PipeTimer;
  readonly #onClosed: () => void;
  readonly #followed = new Set<FollowedTree>();
  readonly #known = new Map<number, Known>();
  #recent: ProcessEvent[] = [];
  /** The watch that is followed, and what it has said was there when it began, until it has said it all. */
  #watch: string | undefined;
  #there: ToldProcess[] | undefined;
  readonly #closed = new AbortController();
  /** The pause it is in, if it is in one. */
  #pausing: { end(): void } | undefined;

  constructor(
    first: ProcessEventsReply,
    options: { ask: Ask; root: number; timer: PipeTimer; closed(): void },
  ) {
    this.coverage = "partial";
    if (first.coverage === "complete") {
      this.coverage = "complete";
    }
    this.#ask = options.ask;
    this.#root = options.root;
    this.#timer = options.timer;
    this.#onClosed = options.closed;
    this.#take(first);
  }

  #tell(event: ProcessEvent): void {
    if (event.kind === "exited") {
      this.#known.delete(event.pid);
    } else {
      const { pid, command, workDir } = event;
      let parent = this.#known.get(pid)?.parent ?? this.#root;
      if (event.kind === "started") {
        ({ parent } = event);
      }
      this.#known.set(pid, { parent, command, workDir });
    }
    this.#recent.push(event);
    if (this.#recent.length > 2 * KEPT) {
      this.#recent = this.#recent.slice(-KEPT);
    }
    for (const followed of this.#followed) {
      followed.tell(event);
    }
  }

  /**
   * A new watch begins with everything there is, so what it does not name has ended unseen. That can take several
   * answers, and nothing is told before the last of them: a process on the next one has not ended.
   */
  #take({ watch, there, events }: ProcessEventsReply): void {
    if (watch !== this.#watch) {
      this.#watch = watch;
      this.#there = [];
    }
    const begun = this.#there;
    if (begun === undefined) {
      this.#tellAll(events);
      return;
    }
    begun.push(...events);
    if (begun.length < there) {
      return;
    }
    this.#there = undefined;
    const pids = new Set(begun.slice(0, there).map(({ pid }) => pid));
    for (const pid of this.#known.keys()) {
      if (!pids.has(pid)) {
        this.#tell({ kind: "exited", pid, code: null, signal: null });
      }
    }
    this.#tellAll(begun);
  }

  #tellAll(events: readonly ProcessEvent[]): void {
    for (const event of events) {
      this.#tell(event);
    }
  }

  #pause(milliseconds: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    const cancel = this.#timer.after(milliseconds, resolve);
    this.#pausing = {
      end: (): void => {
        cancel();
        resolve();
      },
    };
    return promise;
  }

  async listen(first: ProcessEventsReply): Promise<void> {
    await runUntilDone(first, async (last): Promise<LoopStep<ProcessEventsReply>> => {
      // What a new watch found is asked for page after page: the program may be about to end, and it needs them all.
      if (this.#there === undefined) {
        await this.#pause(PAUSE_MS);
      }
      if (this.#closed.signal.aborted) {
        return { kind: "done" };
      }
      const reply = await this.#ask({ root: this.#root, watch: last.watch, after: last.next });
      if (reply === undefined) {
        await this.#pause(RETRY_MS);
        return { kind: "continue", next: last };
      }
      if (reply.coverage === "none") {
        // It cannot say what runs, which is not that nothing does.
        throw new Error("the daemon that runs now hears of no processes");
      }
      this.#take(reply);
      return { kind: "continue", next: reply };
    });
  }

  /** All that was told since `root` began, or, when that is long ago, what is there now. A parent comes first in both. */
  #since(root: number): readonly ProcessEvent[] {
    const start = this.#recent.findLastIndex(({ kind, pid }) => kind === "started" && pid === root);
    if (start >= 0) {
      return this.#recent.slice(start);
    }
    return [...this.#known].map(([pid, known]): ProcessEvent => ({ kind: "started", pid, ...known }));
  }

  follow(root: number, hear: Hear): Following {
    const followed = new FollowedTree(root, hear);
    this.#followed.add(followed);
    for (const event of this.#since(root)) {
      followed.tell(event);
    }
    return {
      isWhole: true,
      stop: (): void => {
        this.#followed.delete(followed);
      },
    };
  }

  hurry(): void {
    this.#pausing?.end();
  }

  close(): void {
    this.#closed.abort();
    this.#pausing?.end();
    this.#followed.clear();
    this.#onClosed();
  }
}

/** The daemon's events for what is below `root`; undefined when it has none to tell or does not answer. */
async function daemonProcessEvents(options: {
  readonly ask: Ask;
  readonly root: number;
  readonly timer: PipeTimer;
  failed(error: unknown): void;
  closed(): void;
}): Promise<ProcessEvents | undefined> {
  const first = await options.ask({ root: options.root });
  if (first === undefined || first.coverage === "none") {
    return undefined;
  }
  const events = new DaemonProcessEvents(first, options);
  events.listen(first).catch(options.failed);
  return events;
}

export type { Ask };
export { daemonProcessEvents };
