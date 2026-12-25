import type { ProcessEvent, ProcessEvents } from "@seatd/host/process-events.port";
import type { ProcessFacts, ProcessUse } from "@seatd/host/process-facts.port";
import type { PipeProcessFrameBody } from "@seatd/protocol/pipe-stream-v2.types";
import { type PipeTimer, within } from "../pipe/pipe-timer.service.ts";
import { MeasuredUse } from "./measured-use.service.ts";

/*
 * What the host says runs below the program, as journal frames: one when a process starts, one when it ends, and one
 * more start when it becomes another program after it was told of.
 */

/** A new process is its parent's program until it becomes its own, which takes a moment. It is told of after that. */
const BECOMES_MS = 100;
/** What each process uses is looked at this often (measured-use.service.ts). */
const MEASURED_MS = 1000;
const FIRST_MEASURED_MS = 250;
/** How long the program's own end may take to be told. Past it, the launcher ends without the last of the news. */
const LAST_NEWS_MS = 1000;

interface Recording {
  readonly timer: PipeTimer;
  readonly signals: ReadonlyMap<string, number>;
  readonly processes?: ProcessFacts | undefined;
  record(frame: PipeProcessFrameBody, at: number): void;
}

interface Below {
  readonly parent: number;
  /** Empty when nobody can say. */
  command: string;
  workDir: string | undefined;
  readonly use: MeasuredUse | undefined;
  /** When it last became what it is. */
  at: number;
  /** The program it was last told of as. */
  told: string | undefined;
  cancel(): void;
}

class ProcessRecorder {
  readonly #run: Recording;
  readonly #root: number;
  readonly #below = new Map<number, Below>();
  readonly #ended = Promise.withResolvers<void>();
  readonly #events: ProcessEvents;
  readonly #stop: () => void;
  readonly #use: MeasuredUse | undefined;
  #cancelMeasure: () => void;

  constructor(events: ProcessEvents, root: number, run: Recording) {
    this.#run = run;
    this.#root = root;
    this.#events = events;
    this.#use = this.#measured();
    this.#stop = events.follow(root, (event) => this.#hear(event)).stop;
    this.#cancelMeasure = run.timer.after(FIRST_MEASURED_MS, () => this.#measure());
  }

  #measured(): MeasuredUse | undefined {
    const { processes } = this.#run;
    return processes && new MeasuredUse(processes);
  }

  #measure(): void {
    this.#use?.look(this.#root);
    for (const [pid, { use }] of this.#below) {
      use?.look(pid);
    }
    this.#cancelMeasure = this.#run.timer.after(MEASURED_MS, () => this.#measure());
  }

  #signalNamed(signal: number | null): string | null {
    return [...this.#run.signals].find(([, number]) => number === signal)?.[0] ?? null;
  }

  #tell(pid: number, below: Below): void {
    below.cancel();
    if (below.told === below.command) {
      return;
    }
    below.told = below.command;
    this.#run.record(
      {
        kind: "process",
        event: "started",
        pid,
        parentPid: below.parent,
        command: below.command,
        coverage: "events",
        ...(below.workDir !== undefined && { cwd: below.workDir }),
      },
      below.at,
    );
  }

  #started(event: Extract<ProcessEvent, { kind: "started" }>): void {
    const { pid, parent, at = this.#run.timer.now() } = event;
    const below: Below = {
      parent,
      command: event.command ?? this.#below.get(parent)?.command ?? "",
      workDir: event.workDir ?? undefined,
      use: this.#measured(),
      at,
      told: undefined,
      cancel: this.#run.timer.after(BECOMES_MS, () => this.#tell(pid, below)),
    };
    this.#below.set(pid, below);
  }

  #exited(event: Extract<ProcessEvent, { kind: "exited" }>): void {
    const { pid, code, signal, at = this.#run.timer.now() } = event;
    if (pid === this.#root) {
      this.#ended.resolve();
      return;
    }
    const below = this.#below.get(pid);
    if (below === undefined) {
      return;
    }
    this.#below.delete(pid);
    this.#tell(pid, below);
    const use = below.use?.last;
    this.#run.record(
      {
        kind: "process",
        event: "exited",
        pid,
        parentPid: below.parent,
        command: below.command,
        coverage: "events",
        ...(below.workDir !== undefined && { cwd: below.workDir }),
        ...(use !== undefined && { use }),
        code,
        signal: this.#signalNamed(signal),
      },
      at,
    );
  }

  #hear(event: ProcessEvent): void {
    if (event.kind === "started") {
      this.#started(event);
    } else if (event.kind === "exited") {
      this.#exited(event);
    } else if (event.pid === this.#root) {
      this.#use?.becameAnother();
    } else {
      const below = this.#below.get(event.pid);
      if (below !== undefined) {
        // It is no longer what it was. With no command, what it became had gone before it could be read, and its folder
        // is still the one it had, which a new program does not change. With one, a folder not said has no name to give.
        below.command = event.command ?? "";
        if (event.command !== null) {
          below.workDir = event.workDir ?? undefined;
        }
        below.at = event.at ?? this.#run.timer.now();
        below.use?.becameAnother();
        this.#tell(event.pid, below);
      }
    }
  }

  /** Once the program has ended: waits until all it started before that is told of, and gives what it used. */
  async end(): Promise<ProcessUse | undefined> {
    this.#events.hurry?.();
    await within(this.#run.timer, this.#ended.promise, { milliseconds: LAST_NEWS_MS });
    this.#stop();
    this.#cancelMeasure();
    for (const [pid, below] of this.#below) {
      this.#tell(pid, below);
    }
    return this.#use?.last;
  }
}

export { ProcessRecorder };
