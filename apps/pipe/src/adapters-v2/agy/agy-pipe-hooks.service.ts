import type { AgyHandOver } from "./agy-hand-over.service.ts";
import { GOES_ON, LETS_END, stoppedAnswerOf } from "./agy-hook-answers.policy.ts";
import type { AgyHookRun } from "./agy-pipe.types.ts";
import type { AgyAsks } from "./agy-pipe-asks.service.ts";
import type { AgyIntake } from "./agy-pipe-intake.service.ts";
import type { AgyOutput } from "./agy-pipe-output.service.ts";
import type { AgyTurn } from "./agy-pipe-turn.service.ts";

/*
 * What the hooks of the conversation itself are answered, as its newest process runs them: before a model call with the
 * messages that wait, before a tool call with what the person decides, and at the end of a turn with whether `agy` goes
 * on, ends, or waits for its background work.
 */

interface AgyPipeHooksEdges {
  readonly intake: AgyIntake;
  readonly turn: AgyTurn;
  readonly output: AgyOutput;
  readonly asks: AgyAsks;
  readonly handOver: AgyHandOver;
  /** Takes in what the transcript holds by now; false when the process it was read for ended meanwhile. */
  readOn(): Promise<boolean>;
}

class AgyPipeHooks {
  readonly edges: AgyPipeHooksEdges;
  /** The turn was stopped with work left in the background: `agy` is told to go no further until it would stop. */
  isStopping: boolean;

  constructor(edges: AgyPipeHooksEdges) {
    this.edges = edges;
    this.isStopping = false;
  }

  async run(run: AgyHookRun): Promise<void> {
    const { intake } = this.edges;
    if (run.event === "Stop") {
      await this.stopped(run);
    } else if (run.event === "PreInvocation" && intake.messages.length > 0) {
      this.isStopping = false;
      run.answer(intake.take());
    } else if (this.isStopping) {
      run.answer(stoppedAnswerOf(run.event));
    } else if (run.event === "PreToolUse") {
      await this.asked(run);
    } else if (run.event === "PreInvocation") {
      run.answer(intake.take());
    } else {
      run.answer({});
    }
  }

  async asked(run: AgyHookRun): Promise<void> {
    const { asks, handOver, output } = this.edges;
    // The reply that made the call is in the transcript by now, with the thinking that is shown before it.
    if (!(await this.edges.readOn()) || this.isStopping) {
      run.answer(stoppedAnswerOf(run.event));
      return;
    }
    if (run.call !== undefined && run.step !== undefined) {
      output.call(run.call, run.step, run.process);
      handOver.current.subagents.called(run.call, run.step);
    }
    asks.ask(run, undefined);
  }

  async stopped(run: AgyHookRun): Promise<void> {
    const { handOver, intake, output, turn } = this.edges;
    if (!(await this.edges.readOn())) {
      run.answer(stoppedAnswerOf(run.event));
      return;
    }
    if (!run.isIdle) {
      this.isStopping = false;
    }
    const isMessageWaiting = intake.messages.length > 0;
    if (isMessageWaiting && !(run.isIdle && turn.runner.isOutdated())) {
      run.answer(GOES_ON);
    } else if (run.isIdle) {
      // What a subagent that was killed had started ended with it, and ran no hook of its end either.
      handOver.current.subagents.lost();
      // The pipe's own result follows. It ends the turn, or has the message that waits given to the next process.
      run.answer(LETS_END);
    } else {
      if (!isMessageWaiting) {
        turn.finish({ kind: "done", usage: output.takeSpent() });
      }
      handOver.current.hold(run);
    }
  }
}

export { AgyPipeHooks };
