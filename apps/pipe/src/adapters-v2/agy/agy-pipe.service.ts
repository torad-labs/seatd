import type { WakeupTranscriptStep } from "../../acp/acp.types.ts";
import { describeError } from "../../acp/acp-error.policy.ts";
import type { AgySettings } from "../../acp/agy-connection.types.ts";
import { AgyHandOver } from "./agy-hand-over.service.ts";
import { GOES_ON, LETS_END, STOPPED, stoppedAnswerOf } from "./agy-hook-answers.policy.ts";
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
 * An interrupt ends the process and every command it runs, and so does a turn `agy` gives up. The next process takes
 * the conversation up where it was. With work in the background a stop ends the turn alone: the call it is in is
 * ended, and `agy` is told to go no further.
 *
 * `agy` takes a model, an effort and its folders only as it starts, and keeps an MCP server it connected until it ends.
 * With nothing running the next message after a change starts another process. With work in the background the process
 * stays to run it, and another takes the conversation (`agy-hand-over.service.ts`).
 */

class AgyPipe {
  readonly deps: AgyPipeDeps;
  readonly runner: AgyRunner;
  readonly output: AgyOutput;
  readonly asks: AgyAsks;
  readonly intake = new AgyIntake();
  readonly turn: AgyTurn;
  readonly handOver: AgyHandOver;
  isStopping: boolean;
  /** What `agy` said and asked is taken in the order it came. */
  chain: Promise<void> = Promise.resolve();

  constructor(deps: AgyPipeDeps, settings: AgySettings) {
    this.deps = deps;
    this.isStopping = false;
    this.runner = new AgyRunner(
      {
        ...deps,
        onLine: (program: AgyProgram, line: AgyLine): void => this.said(program, line),
        onExit: (program: AgyProgram): void => this.take(() => this.exited(program)),
      },
      settings,
    );
    this.turn = new AgyTurn(this.intake, this.runner, { ...deps, lost: (): void => this.handOver.abandon() });
    this.asks = new AgyAsks(deps.tell);
    this.output = new AgyOutput((event) => {
      if (!this.isStopping || event.kind === "result") {
        deps.tell(event);
      }
    });
    this.handOver = new AgyHandOver({
      ...deps,
      take: (next: () => Promise<void>): void => this.take(next),
      runner: this.runner,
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

  /** The settings hold from the next message on, whatever `agy` left running. */
  configure(settings: AgySettings): void {
    this.runner.settings = { ...this.runner.settings, ...settings };
    this.handOver.configured();
  }

  /** Gives `agy` a message; settled with the end of the turn it goes in. */
  async send(message: AgyMessage): Promise<AgyMessageAnswer> {
    for (const context of message.context ?? []) {
      this.intake.tell(context);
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

  async stop(): Promise<void> {
    if (this.turn.phase === "idle" || this.background.isHolding()) {
      return;
    }
    if (this.turn.phase === "saying") {
      this.turn.finish({ kind: "stopped" });
    } else if (this.background.isAnythingLeft()) {
      this.isStopping = true;
      this.asks.denyAll(STOPPED);
      this.deps.stopCommands(this.output.openCalls());
      this.turn.finish({ kind: "stopped" });
    } else {
      await this.endProcess();
    }
  }

  /** Ends the process, with the turn and all else it runs. A message sent from here on waits for the next one. */
  async endProcess(): Promise<void> {
    const turn = this.turn.close();
    this.processOver();
    await this.runner.end();
    turn?.resolve({ kind: "stopped" });
  }

  /** Nothing is under way any more, and nothing the process ran or asked is left. */
  processOver(): void {
    this.turn.phase = "idle";
    this.isStopping = false;
    this.asks.lost((conversation) => this.handOver.parkedOf(conversation) !== undefined);
    this.background.lost();
    this.output.isGapped = false;
  }

  close(): void {
    this.runner.close();
    this.handOver.close();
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
    this.take(async () => {
      if (program === this.runner.program) {
        await this.line(line);
      } else {
        this.handOver.line(program, line);
      }
    });
  }

  hook(run: AgyHookRun): void {
    const { program } = this.runner;
    this.take(async () => {
      const isOthers = run.process !== undefined && run.process !== program?.id;
      const isOver = program === undefined || program !== this.runner.program || isOthers;
      if (this.handOver.hook(run, isOver)) {
        return;
      }
      if (isOver) {
        run.answer(stoppedAnswerOf(run.event));
      } else {
        await this.rootHook(run);
      }
    });
  }

  async rootHook(run: AgyHookRun): Promise<void> {
    if (run.event === "Stop") {
      await this.stopped(run);
    } else if (this.isStopping || (run.event === "PreInvocation" && this.handOver.isNextAwaited())) {
      run.answer(stoppedAnswerOf(run.event));
    } else if (run.event === "PreToolUse") {
      await this.asked(run);
    } else if (run.event === "PreInvocation") {
      run.answer(this.intake.take());
    } else {
      run.answer({});
    }
  }

  async asked(run: AgyHookRun): Promise<void> {
    // The reply that made the call is in the transcript by now, with the thinking that is shown before it.
    if (!(await this.readOn()) || this.isStopping) {
      run.answer(stoppedAnswerOf(run.event));
      return;
    }
    if (run.call !== undefined && run.step !== undefined) {
      this.output.call(run.call, run.step);
      this.background.subagents.called(run.call, run.step);
    }
    this.asks.ask(run, undefined);
  }

  async stopped(run: AgyHookRun): Promise<void> {
    if (!(await this.readOn())) {
      run.answer(stoppedAnswerOf(run.event));
      return;
    }
    this.isStopping = false;
    const isMessageWaiting = this.intake.messages.length > 0;
    if (isMessageWaiting && !this.handOver.isNextAwaited()) {
      run.answer(GOES_ON);
    } else if (run.isIdle) {
      // What a subagent that was killed had started ended with it, and ran no hook of its end either.
      this.background.subagents.running.clear();
      // The pipe's own result follows. It ends the turn, or has the message that waits given to the next process.
      run.answer(LETS_END);
    } else {
      if (!isMessageWaiting) {
        this.turn.finish({ kind: "done", usage: this.output.takeSpent() });
      }
      this.handOver.hold(run);
    }
  }

  step(step: WakeupTranscriptStep): void {
    if (step.kind === "checkpoint") {
      this.intake.compacted();
    }
    this.output.step(step);
    this.handOver.step(step);
  }

  async line(line: AgyLine): Promise<void> {
    if (line.kind === "ready") {
      this.runner.ready(line);
      await this.handOver.started(line.conversation);
    } else if (line.kind === "result") {
      await this.ended(line);
    } else if (line.kind === "ended") {
      this.background.over(line.step);
    } else if (line.kind === "gave_up") {
      this.runner.canRetry = line.canRetry;
    } else if (line.kind === "broken") {
      this.output.isGapped = true;
      this.runner.broken(line);
    } else {
      this.output.line(line);
    }
  }

  async ended(result: Extract<AgyLine, { readonly kind: "result" }>): Promise<void> {
    if (result.isInterrupted) {
      return;
    }
    this.runner.refusal = result.error;
    // `agy` ends with a turn it gives up: its exit follows.
    if (result.error !== undefined || !(await this.readOn())) {
      return;
    }
    if (this.intake.messages.length > 0) {
      // Given after the last hook of the turn that just ended, so no hook took it; the next one takes any after it.
      this.turn.follow(this.turn.sayNext());
      return;
    }
    this.turn.phase = "idle";
    this.turn.finish({ kind: "done", usage: this.output.takeSpent() });
  }

  /**
   * The conversation outlives an `agy` that gave a turn up: the next message starts another. Any other end is a loss,
   * and so is one that took background work with it, or a turn only `agy` knew of, unless a parked process goes on.
   */
  async exited(program: AgyProgram): Promise<void> {
    this.handOver.exited(program);
    const { refusal, canRetry } = this.runner;
    if (!this.runner.exited(program)) {
      return;
    }
    const isOver = refusal !== undefined && this.handOver.isKept();
    await this.deps.readTranscript();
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
      this.handOver.abandon();
    }
  }
}

export { AgyPipe };
