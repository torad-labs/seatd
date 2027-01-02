import { messageOf } from "@seatd/protocol/thrown-error";
import type { WakeupTranscriptStep } from "../../acp/acp.types.ts";
import type { AgySettings } from "../../acp/agy-connection.types.ts";
import { type PipeTimer, SYSTEM_TIMER } from "../../pipe/pipe-timer.service.ts";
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

/** Single owner of the native process. All hooks, results, transcript releases and exits share its queue. */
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

  constructor(deps: AgyPipeDeps, settings: AgySettings, timer: PipeTimer = SYSTEM_TIMER) {
    this.deps = deps;
    this.runner = new AgyRunner(
      {
        ...deps,
        onLine: (program: AgyProgram, line: AgyLine): void => this.said(program, line),
        onExit: (program: AgyProgram): void => this.take(() => this.turn.exited(program)),
      },
      settings,
    );
    this.turn = new AgyTurn(this.intake, this.runner, {
      ...deps,
      canReplace: (): boolean => !this.background.isAnythingLeft(),
      processOver: (): void => this.processOver(),
      timer,
      blocked: (program: AgyProgram): void => this.take(() => this.reconcile(program)),
    });
    this.asks = new AgyAsks(deps.tell);
    this.output = new AgyOutput((event) => {
      if (!this.turn.isStopping || event.kind === "result") {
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

  get background(): AgyHandOver["current"] {
    return this.handOver.current;
  }

  /** Starts `agy` on `conversation`, or on a new one; rejects with `agy`'s own words when it ends first. */
  async open(conversation: string | undefined): Promise<void> {
    this.runner.conversation = conversation;
    await this.runner.start();
  }

  configure(settings: AgySettings): void {
    this.runner.settings = { ...this.runner.settings, ...settings };
  }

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
    const { program } = this.runner;
    if (message.isNow === true && this.turn.isStopping && program !== undefined) {
      this.take(() => this.reconcile(program));
    }
    this.turn.watch();
    return await answer;
  }

  /** Re-read steps before releasing an owner that never reached its next hook. */
  private async reconcile(program: AgyProgram): Promise<void> {
    if (this.turn.needsBoundary(program)) {
      await this.readOn();
    }
    if (!this.turn.needsBoundary(program)) {
      return;
    }
    if (this.background.isAnythingLeft() || this.asks.waiting.size > 0 || this.output.owners.size > 0) {
      this.turn.watch();
      return;
    }
    this.turn.follow(this.runner.end());
    this.processOver();
    this.turn.follow(this.turn.sayNext());
  }

  decide(call: string, decision: AgyDecision): void {
    const run = this.asks.decide(call, decision);
    if (run !== undefined && decision.kind === "answer") {
      this.output.settle(call, run.step, decision.text);
    }
  }

  stop(): void {
    const { phase } = this.turn;
    if (phase === "idle" || this.background.isHolding()) {
      return;
    }
    if (phase === "busy") {
      this.turn.isStopping = true;
      this.asks.denyAll(STOPPED);
      this.deps.stopCommands(this.output.openCalls(this.runner.program?.id));
    }
    this.turn.finish({ kind: "stopped" });
    this.turn.watch();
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
    this.turn.isStopping = false;
    this.asks.lost();
    this.background.lost();
    this.output.owners.clear();
    this.output.isGapped = false;
    this.turn.phase = "idle";
  }

  close(): void {
    this.runner.close();
  }

  /** Recheck the owner after reading the transcript. */
  async readOn(): Promise<boolean> {
    const { program } = this.runner;
    await this.deps.readTranscript();
    this.output.isGapped = false;
    return program === this.runner.program;
  }

  /** A late terminal line or transcript step can release a failed turn without another queued action. */
  take(next?: () => Promise<void> | void): void {
    if (next !== undefined) {
      this.chain = this.chain.then(next);
    }
    this.chain = this.chain
      .then((): void => this.turn.releaseFailed())
      .catch((error: unknown): void => {
        this.deps.log(`seatd-pipe: could not follow agy: ${messageOf(error)}`);
      });
  }

  /** A line of a process that ended before its turn came says nothing of the next one. */
  said(program: AgyProgram, line: AgyLine): void {
    if (program !== this.runner.program) {
      return;
    }
    if (
      line.kind === "gave_up" ||
      (line.kind === "result" && !line.isInterrupted && line.error !== undefined)
    ) {
      if (this.runner.failed(line)) {
        this.take(() => this.gaveUp(program));
      } else if (this.runner.terminal?.settled) {
        this.take();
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
      if (isOver || this.runner.terminal?.settled) {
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
    if (this.runner.terminal?.settled) {
      this.take();
    }
  }

  async line(line: Exclude<AgyLine, { readonly kind: "gave_up" }>): Promise<void> {
    if (line.kind === "ready") {
      this.runner.ready(line);
    } else if (line.kind === "result") {
      await this.ended(line);
    } else if (line.kind === "ended") {
      this.background.over(line.step);
    } else if (line.kind === "broken") {
      this.output.isGapped = true;
      this.runner.broken(line);
    } else {
      this.output.line(line);
    }
  }

  private async gaveUp(program: AgyProgram): Promise<void> {
    const { runner } = this;
    await runner.waitGiveUp(program);
    if (program !== runner.program || program.isOver()) {
      return;
    }
    if (runner.starting !== undefined) {
      program.interrupt();
      return;
    }
    if (!(await this.readOn()) || program.isOver() || runner.refusal === undefined || !runner.terminal) {
      return;
    }
    if (runner.conversation !== undefined) {
      this.asks.refuseOf(runner.conversation, runner.refusal);
    }
    runner.terminal.settled = true;
    this.turn.failed(runner.refusal, runner.canRetry);
    this.turn.isStopping = false;
  }

  async ended(result: Extract<AgyLine, { readonly kind: "result" }>): Promise<void> {
    if (this.runner.terminal || (result.isInterrupted && !this.turn.isStopping)) {
      return;
    }
    if (!(await this.readOn())) {
      return;
    }
    this.turn.isStopping = false;
    if (this.intake.messages.length > 0) {
      // Given after the last hook of the turn that just ended, so no hook took it; the next one takes any after it.
      this.turn.follow(this.turn.sayNext());
      return;
    }
    this.turn.phase = "idle";
    this.turn.finish({ kind: "done", usage: this.output.takeSpent() });
  }
}

export { AgyPipe };
