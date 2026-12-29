import { messageOf } from "@seatd/protocol/thrown-error";
import type { AgySettings } from "../../acp/agy-connection.types.ts";
import { AgyEndedEarly } from "./agy-ended-early.policy.ts";
import type { AgyLine, AgyPipeDeps, AgyProgram } from "./agy-pipe.types.ts";
import { agyLinesOf, isEffortRefusal } from "./agy-pipe-lines.policy.ts";
import { startSignedIn } from "./agy-sign-in.service.ts";

/*
 * The process that runs the conversation, and the next one after it: `agy` takes its settings only as it starts,
 * and an interrupt ends it. The conversation goes on in the next process where it was.
 */

/** Allow both streams to contribute detail. Expiry never authorizes reuse of a half-read pipe. */
const GIVE_UP_STDERR_MS = 20;

type RunnerDeps = Pick<
  AgyPipeDeps,
  "start" | "retryPasswordStore" | "readSignInStamp" | "onEffortRefused" | "log"
> & {
  onLine(program: AgyProgram, line: AgyLine): void;
  onExit(program: AgyProgram): void;
};

class AgyRunner {
  readonly deps: RunnerDeps;
  conversation: string | undefined;
  program: AgyProgram | undefined;
  /** The model the running process uses. */
  model: string | undefined;
  settings: AgySettings;
  started: AgySettings;
  /** The sign-in file stamp observed when the running process started. */
  startedSignIn: string | undefined;
  /** Settled once the newest process takes messages, or ended first; none once it is known which. */
  starting: PromiseWithResolvers<void> | undefined;
  /** A reconnect in progress. */
  reopening: Promise<number> | undefined;
  generation = 0;
  /** The end of the process before the running one: two never run one conversation at once. */
  ending: Promise<void> = Promise.resolve();
  /** Why the process or turn failed, in `agy`'s own words. */
  refusal: string | undefined;
  /** Whether `agy` says that what failed may work later. */
  canRetry: boolean;
  /** One terminal event, reported on independent streams in either order. */
  terminal:
    | { stdout?: string; stderr?: string; settled?: true; readonly paired: PromiseWithResolvers<void> }
    | undefined;
  /** Whether the running process already settled a person's failed turn without exiting. */
  hasGaveUpTurn: boolean;
  isClosed: boolean;

  constructor(deps: RunnerDeps, settings: AgySettings) {
    this.deps = deps;
    this.settings = settings;
    this.started = settings;
    this.canRetry = false;
    this.terminal = undefined;
    this.hasGaveUpTurn = false;
    this.isClosed = false;
  }

  /** Starts a process on the conversation, or on a new one; rejects with `agy`'s own words when it ends first. */
  async start(): Promise<void> {
    const { generation } = this;
    const run = async (): Promise<void> => {
      this.assertCurrent(generation);
      const stamp = await this.deps.readSignInStamp?.();
      this.assertCurrent(generation);
      this.startedSignIn = stamp;
      await this.run();
    };
    try {
      await startSignedIn(run, this.deps);
    } catch (error: unknown) {
      const message = messageOf(error);
      const { effort } = this.settings;
      if (effort === undefined || !isEffortRefusal(message)) {
        throw error;
      }
      this.settings = { ...this.settings, effort: undefined };
      this.deps.onEffortRefused({ effort, message });
      await startSignedIn(run, this.deps);
    }
  }

  run(): Promise<void> {
    if (this.isClosed) {
      throw new Error("agy was not started: the session is closed");
    }
    const starting = Promise.withResolvers<void>();
    this.starting = starting;
    this.refusal = undefined;
    this.canRetry = false;
    this.terminal = undefined;
    this.hasGaveUpTurn = false;
    this.started = this.settings;
    const program = this.deps.start({
      conversation: this.conversation,
      settings: this.settings,
      onLine: (text: string): void => {
        for (const line of agyLinesOf(text)) {
          this.deps.onLine(program, line);
        }
      },
    });
    this.program = program;
    const seen = (): void => this.deps.onExit(program);
    program.exited.then(seen, seen);
    return starting.promise;
  }

  ready(line: Extract<AgyLine, { readonly kind: "ready" }>): void {
    this.conversation = line.conversation;
    this.model = line.model;
    this.starting?.resolve();
    this.starting = undefined;
  }

  /** Only the first half schedules settlement. Capture both synchronously, even just before EOF. */
  failed(line: Extract<AgyLine, { kind: "gave_up" | "result" }>): boolean {
    const first = this.terminal === undefined;
    this.terminal ??= { paired: Promise.withResolvers<void>() };
    const failure = this.terminal;
    if (line.kind === "gave_up") {
      failure.stderr = line.message;
      this.canRetry = line.canRetry;
    } else if (line.error !== undefined) {
      failure.stdout = line.error;
    }
    this.refusal = failure.stdout ?? failure.stderr;
    if (failure.stdout !== undefined && failure.stderr !== undefined) {
      failure.paired.resolve();
    }
    return first;
  }

  async waitGiveUp(program: AgyProgram): Promise<void> {
    const pending = this.terminal;
    if (pending !== undefined && program === this.program && !program.isOver()) {
      await Promise.race([pending.paired.promise, program.exited, Bun.sleep(GIVE_UP_STDERR_MS)]);
    }
  }

  clearRefusal(hasTurn: boolean): void {
    this.refusal = undefined;
    this.canRetry = false;
    this.terminal = undefined;
    this.hasGaveUpTurn = hasTurn;
  }

  /**
   * Reports the line. What it said of a reply, the transcript has too, and the end of a step is read from what is left
   * of it (`agyLinesOf`). A start or an end it was to tell is told nowhere else: `agy` is ended, and what waits on it
   * fails with the reason.
   */
  broken(line: Extract<AgyLine, { readonly kind: "broken" }>): void {
    this.deps.log(`seatd-pipe: agy wrote a line that is no JSON record: ${JSON.stringify(line.text)}`);
    if (line.isAwaited) {
      this.refusal = "agy said that it was ready or done in a line that is no JSON record";
      this.program?.interrupt();
    }
  }

  /** Whether the running process is lost with this exit: one ended here, or that never started, is not. */
  exited(program: AgyProgram): boolean {
    if (program !== this.program) {
      return false;
    }
    this.program = undefined;
    this.hasGaveUpTurn = false;
    this.terminal?.paired.resolve();
    const { starting } = this;
    this.starting = undefined;
    if (this.refusal === undefined) {
      starting?.reject(new AgyEndedEarly("agy ended before it was ready"));
    } else {
      starting?.reject(new Error(this.refusal));
    }
    return starting === undefined;
  }

  /** Whether the running process started under other settings than those asked for. */
  isOutdated(): boolean {
    return this.program !== undefined && !Bun.deepEquals(this.started, this.settings);
  }

  /** A process that takes messages under the settings and sign-in asked for. */
  async current(options?: { readonly canReplace?: boolean }): Promise<void> {
    if (this.reopening !== undefined) {
      await this.reopening;
    }
    await this.acquire(options?.canReplace !== false);
  }

  /** Re-read agy's own MCP configuration, retaining its conversation. A racing prompt joins this start. */
  reopen(now: () => number): Promise<number> {
    if (this.reopening !== undefined) {
      return this.reopening;
    }
    const ended = this.end();
    const { generation } = this;
    const opening = ended
      .then(async (): Promise<number> => {
        this.assertCurrent(generation);
        const at = now();
        await this.acquire();
        return at;
      })
      .finally((): void => {
        if (this.reopening === opening) {
          this.reopening = undefined;
        }
      });
    this.reopening = opening;
    return opening;
  }

  private assertCurrent(generation: number): void {
    if (generation !== this.generation) {
      throw new Error("Gemini startup was interrupted by a change of process.");
    }
  }

  private async acquire(canReplace = true): Promise<void> {
    if (this.isOutdated()) {
      await this.end();
    } else if (this.program !== undefined) {
      if (canReplace && this.deps.readSignInStamp !== undefined) {
        const { generation } = this;
        const stamp = await this.deps.readSignInStamp();
        this.assertCurrent(generation);
        if (stamp !== this.startedSignIn) {
          await this.end();
        }
      }
      if (this.program !== undefined) {
        return;
      }
    }
    const { generation } = this;
    await this.ending;
    this.assertCurrent(generation);
    if (this.program === undefined) {
      await this.start();
    }
  }

  /** Ends the process, which the conversation outlives. */
  end(): Promise<void> {
    this.generation += 1;
    this.reopening = undefined;
    this.starting?.reject(new Error("Gemini startup was interrupted by a change of process."));
    this.starting = undefined;
    const { program } = this;
    if (program !== undefined) {
      this.program = undefined;
      program.interrupt();
      this.ending = program.exited;
    }
    return this.ending;
  }

  /** Ends the process, and starts none after it. */
  close(): void {
    this.isClosed = true;
    this.program?.close();
  }
}

export { AgyRunner };
