import type { WakeupTranscriptStep } from "../../acp/acp.types.ts";
import { describeError } from "../../acp/acp-error.policy.ts";
import type { AgySettings } from "../../acp/agy-connection.types.ts";
import { AgyHandOver } from "./agy-hand-over.service.ts";
import { STOPPED, stoppedAnswerOf } from "./agy-hook-answers.policy.ts";
import type {
  AgyDecision,
  AgyHookRun,
  AgyLine,
  AgyMessage,
  AgyMessageAnswer,
  AgyPipeDeps,
  AgyProgram,
} from "./agy-pipe.types.ts";
import { AgyAsks } from "./agy-pipe-asks.service.ts";
import { AgyPipeHooks } from "./agy-pipe-hooks.service.ts";
import { AgyIntake } from "./agy-pipe-intake.service.ts";
import { AgyOutput } from "./agy-pipe-output.service.ts";
import { AgyRunner } from "./agy-pipe-runner.service.ts";
import { AgyTurn } from "./agy-pipe-turn.service.ts";

/*
 * One `agy` conversation, driven over `agy`'s own pipe and the hooks it runs (agy 1.6.2).
 *
 * The pipe takes a message only when the conversation is wholly idle, with nothing left running in the background. At
 * any other time a message goes in through a hook: before the next model call while `agy` works, and at once while it
 * only waits on background work, since its `Stop` hook is then left unanswered until there is something to go on with.
 *
 * Stop interrupts calls and the generation at its next hook. Configuration is applied at an idle boundary.
 * A replacement waits for its predecessor to exit, even if no task has yet reported its first hook.
 */

class AgyPipe {
  readonly deps: AgyPipeDeps;
  readonly runner: AgyRunner;
  readonly output: AgyOutput;
  readonly asks: AgyAsks;
  readonly intake = new AgyIntake();
  readonly turn: AgyTurn;
  readonly handOver: AgyHandOver;
  readonly hooks: AgyPipeHooks;
  /** What `agy` said and asked is taken in the order it came. */
  chain: Promise<void> = Promise.resolve();

  constructor(deps: AgyPipeDeps, settings: AgySettings) {
    this.deps = deps;
    this.runner = new AgyRunner(
      {
        ...deps,
        onLine: (program: AgyProgram, line: AgyLine): void => this.said(program, line),
        onExit: (program: AgyProgram): void => this.take(() => this.exited(program)),
      },
      settings,
    );
    const canReplace = (): boolean => !this.background.isAnythingLeft();
    this.turn = new AgyTurn(this.intake, this.runner, { ...deps, lost: deps.onLost, canReplace });
    this.asks = new AgyAsks(deps.tell);
    this.output = new AgyOutput((event) => {
      if (!this.hooks.isStopping || event.kind === "result") {
        deps.tell(event);
      }
    });
    this.handOver = new AgyHandOver({
      ...deps,
      turn: this.turn,
      intake: this.intake,
      endProcess: (): Promise<void> => this.endProcess(),
      background: {
        ...deps,
        asks: this.asks,
        output: this.output,
        take: (next: () => void): void => this.take(next),
      },
    });
    const { asks, handOver, intake, output, turn } = this;
    this.hooks = new AgyPipeHooks({
      ...{ asks, handOver, intake, output, turn },
      readOn: (): Promise<boolean> => this.readOn(),
    });
  }

  /** What the newest process left running. */
  get background(): AgyHandOver["current"] {
    return this.handOver.current;
  }

  /** Starts `agy` on `conversation`, or on a new one; rejects with `agy`'s own words when it ends first. */
  async open(conversation: string | undefined): Promise<void> {
    this.runner.conversation = conversation;
    await this.runner.start();
  }

  /** Startup settings take effect on the next idle launch. Steering remains available throughout. */
  configure(settings: AgySettings): void {
    this.runner.settings = { ...this.runner.settings, ...settings };
  }

  /** Gives `agy` a message; settled with the end of the turn it goes in. */
  async send(message: AgyMessage): Promise<AgyMessageAnswer> {
    for (const context of message.context ?? []) {
      if (!context.isForMessage) {
        this.intake.tell(context);
      }
    }
    if (this.turn.current === undefined) {
      this.output.takeSpent();
    }
    const answer = this.turn.endOf(message);
    this.handOver.give(message);
    return await answer;
  }

  decide(call: string, decision: AgyDecision): void {
    const run = this.asks.decide(call, decision);
    if (run !== undefined && decision.kind === "answer") {
      this.output.settle(call, run.step, decision.text);
    }
  }

  stop(): Promise<void> {
    if (this.turn.phase === "idle" || this.background.isHolding()) {
      return Promise.resolve();
    }
    if (this.turn.phase === "saying") {
      this.turn.finish({ kind: "stopped" });
    } else {
      this.hooks.isStopping = true;
      this.asks.denyAll(STOPPED);
      this.deps.stopCommands(this.output.openCalls(this.runner.program?.id));
      this.turn.finish({ kind: "stopped" });
    }
    return Promise.resolve();
  }

  /** Ends the process, with the turn and all else it runs. A message sent from here on waits for the next one. */
  async endProcess(): Promise<void> {
    const turn = this.turn.close();
    // Detach the old program before an idle callback can request a new one.
    const ended = this.runner.end();
    this.processOver();
    await ended;
    turn?.resolve({ kind: "stopped" });
  }

  /** Nothing is under way any more, and nothing the process ran or asked is left. */
  processOver(): void {
    this.turn.phase = "idle";
    this.hooks.isStopping = false;
    this.asks.lost();
    this.background.lost();
    this.output.isGapped = false;
  }

  close(): void {
    this.runner.close();
  }

  /**
   * Takes in what the transcript holds by now; false when the process it was read for ended meanwhile. `agy` is
   * between two replies then, so what a lost line said of one is told.
   */
  async readOn(): Promise<boolean> {
    const { program } = this.runner;
    await this.deps.readTranscript();
    this.output.isGapped = false;
    return program === this.runner.program;
  }

  take(next: () => Promise<void> | void): void {
    this.chain = this.chain.then(next).catch((error: unknown): void => {
      this.deps.log(`seatd-pipe: could not follow agy: ${describeError(error)}`);
    });
  }

  /** A line of a process that ended before its turn came says nothing of the next one. */
  said(program: AgyProgram, line: AgyLine): void {
    if (line.kind === "gave_up") {
      if (program === this.runner.program) {
        this.runner.gaveUp(line.canRetry);
      }
      return;
    }
    this.take(async () => {
      if (program === this.runner.program) {
        await this.line(line);
      }
    });
  }

  hook(run: AgyHookRun): void {
    const { program } = this.runner;
    this.take(async () => {
      const isOthers = run.process !== undefined && run.process !== program?.id;
      const isOver = program === undefined || program !== this.runner.program || isOthers;
      if (!isOver && run.conversation !== this.runner.conversation) {
        this.background.hook(run);
        return;
      }
      if (isOver) {
        run.answer(stoppedAnswerOf(run.event));
      } else {
        await this.hooks.run(run);
      }
    });
  }

  step(step: WakeupTranscriptStep): void {
    if (step.kind === "checkpoint") {
      this.intake.compacted();
    }
    this.output.step(step);
    this.background.step(step);
  }

  async line(line: AgyLine): Promise<void> {
    if (line.kind === "ready") {
      this.runner.ready(line);
    } else if (line.kind === "result") {
      await this.ended(line);
    } else if (line.kind === "ended") {
      this.background.over(line.step);
    } else if (line.kind === "gave_up") {
      this.runner.gaveUp(line.canRetry);
    } else if (line.kind === "broken") {
      this.output.isGapped = true;
      this.runner.broken(line);
    } else {
      this.output.line(line);
    }
  }

  /**
   * `agy` 1.6.4 stays open on `stream-json` once a turn has written a step, and exits when it has written none.
   * Either way the failed turn ends here unless the process is already ending, when `exited` settles it.
   */
  async gaveUp(refusal: string): Promise<void> {
    const { program } = this.runner;
    if (program === undefined) {
      return;
    }
    await this.runner.waitGiveUp(program);
    if (!(await this.readOn()) || program.isOver()) {
      return;
    }
    const { canRetry, conversation } = this.runner;
    const { isStopping } = this.hooks;
    this.hooks.isStopping = false;
    if (conversation !== undefined) {
      this.asks.refuseOf(conversation, refusal);
    }
    this.output.owners.clear();
    this.turn.gaveUp(refusal, { canRetry, isStopping });
  }

  async ended(result: Extract<AgyLine, { readonly kind: "result" }>): Promise<void> {
    if (result.isInterrupted && !this.hooks.isStopping) {
      return;
    }
    if (!result.isInterrupted) {
      this.runner.refusal = result.error;
    }
    if (this.runner.refusal !== undefined) {
      if (this.runner.starting === undefined) {
        await this.gaveUp(this.runner.refusal);
      }
      return;
    }
    if (!(await this.readOn())) {
      return;
    }
    this.hooks.isStopping = false;
    if (this.intake.messages.length > 0) {
      // Given after the last hook of the turn that just ended, so no hook took it; the next one takes any after it.
      this.turn.follow(this.turn.sayNext());
      return;
    }
    this.turn.phase = "idle";
    this.turn.finish({ kind: "done", usage: this.output.takeSpent() });
  }

  /** Losing background work or a turn only the process knew of is still a loss. */
  async exited(program: AgyProgram): Promise<void> {
    const { refusal, canRetry } = this.runner;
    const hasIdleExit = this.runner.hasGaveUpTurn && !this.background.isAnythingLeft();
    const hasEndedTurn = refusal !== undefined && this.turn.current !== undefined;
    if (!this.runner.exited(program)) {
      return;
    }
    // An idle exit can race the next send, including during the transcript read.
    // That message belongs to the successor, never to the already settled turn.
    if (hasIdleExit && this.turn.phase === "idle") {
      this.processOver();
    }
    const isOver = hasEndedTurn && !this.background.isAnythingLeft();
    await this.deps.readTranscript();
    if (hasIdleExit) {
      return;
    }
    this.processOver();
    if (refusal === undefined) {
      this.turn.finish({ kind: "lost" });
    } else if (this.turn.current === undefined) {
      // It gave up what it began itself: nobody waits for an answer that says why.
      this.deps.tell({ kind: "text", text: refusal });
    } else {
      this.turn.finish({ kind: "failed", message: refusal, canRetry });
    }
    if (!isOver) {
      this.deps.onLost();
    }
  }
}

export { AgyPipe };
