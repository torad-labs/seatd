import type { ProcessEvent, ProcessEvents } from "@seatd/host/process-events.port";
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
  readonly #followed = new Set<FollowedTree>();
  readonly #known = new Map<number, Known>();
  readonly #closed = new AbortController();

  constructor(first: ProcessEventsReply, options: { ask: Ask; root: number; timer: PipeTimer }) {
    this.coverage = "partial";
    if (first.coverage === "complete") {
      this.coverage = "complete";
    }
    this.#ask = options.ask;
    this.#root = options.root;
    this.#timer = options.timer;
    this.#take(first, undefined);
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
    for (const followed of this.#followed) {
      followed.tell(event);
    }
  }

  /** A new watch begins with everything there is, so what it does not name has ended unseen. */
  #take(reply: ProcessEventsReply, watch: string | undefined): void {
    if (reply.watch !== watch) {
      const there = new Set(reply.events.map(({ pid }) => pid));
      for (const pid of this.#known.keys()) {
        if (!there.has(pid)) {
          this.#tell({ kind: "exited", pid, code: null, signal: null });
        }
      }
    }
    for (const event of reply.events) {
      this.#tell(eventOf(event));
    }
  }

  #pause(milliseconds: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    const cancel = this.#timer.after(milliseconds, resolve);
    this.#closed.signal.addEventListener("abort", () => {
      cancel();
      resolve();
    });
    return promise;
  }

  async listen(first: ProcessEventsReply): Promise<void> {
    await runUntilDone(first, async (last): Promise<LoopStep<ProcessEventsReply>> => {
      await this.#pause(PAUSE_MS);
      if (this.#closed.signal.aborted) {
        return { kind: "done" };
      }
      const reply = await this.#ask({ root: this.#root, watch: last.watch, after: last.next });
      if (reply === undefined) {
        await this.#pause(RETRY_MS);
        return { kind: "continue", next: last };
      }
      this.#take(reply, last.watch);
      return { kind: "continue", next: reply };
    });
  }

  follow(root: number, hear: Hear): () => void {
    const followed = new FollowedTree(root, hear);
    this.#followed.add(followed);
    // In the order they were told of, so a parent comes before its children.
    for (const [pid, known] of this.#known) {
      followed.tell({ kind: "started", pid, ...known });
    }
    return (): void => {
      this.#followed.delete(followed);
    };
  }

  close(): void {
    this.#closed.abort();
    this.#followed.clear();
  }
}

function eventOf({ at: _at, ...event }: ToldProcess): ProcessEvent {
  return event;
}

/** The daemon's events for what is below `root`; undefined when it has none to tell or does not answer. */
async function daemonProcessEvents(options: {
  readonly ask: Ask;
  readonly root: number;
  readonly timer: PipeTimer;
  failed(error: unknown): void;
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
