import type { WakeupTranscriptStep } from "../../acp/acp.types.ts";
import { AgyBackground, type AgyBackgroundOptions } from "./agy-background.service.ts";
import { endedWithAgyOf, stillRunningOf, WORD_CAME } from "./agy-hand-over-words.policy.ts";
import { LETS_END } from "./agy-hook-answers.policy.ts";
import type { AgyHookRun, AgyLine, AgyProgram } from "./agy-pipe.types.ts";
import type { AgyIntake } from "./agy-pipe-intake.service.ts";
import type { AgyRunner } from "./agy-pipe-runner.service.ts";
import type { AgyTurn } from "./agy-pipe-turn.service.ts";

/*
 * What the conversation runs in the background, and in which of its processes. `agy` takes a model and an effort only
 * as it starts, and what it left running would end with it. So a process with work left when either changes is parked:
 * it stays, waiting in its `Stop` hook, and another takes the conversation up. A task that ends writes its word in the
 * conversation's own folder, where the newest process reads it before its next model call (agy 1.6.4). A parked process
 * whose work is over, and whose word was read, is killed: asked to end, it would write in a conversation that is
 * another's by now.
 */

interface AgyHandOverOptions {
  readonly runner: AgyRunner;
  readonly turn: AgyTurn;
  readonly intake: AgyIntake;
  readonly background: AgyBackgroundOptions;
}

class AgyHandOver {
  readonly options: AgyHandOverOptions;
  readonly parked = new Map<AgyProgram, AgyBackground>();
  /** What the newest process left running. */
  current: AgyBackground;

  constructor(options: AgyHandOverOptions) {
    this.options = options;
    this.current = new AgyBackground(options.background);
  }

  /** Once `agy` only waits on background work, one that started under other settings leaves the conversation. */
  run(): void {
    if (this.current.isHolding() && this.options.runner.isOutdated()) {
      this.park();
    }
    this.wake();
  }

  /** `agy` would stop with work left: it waits in that hook, and leaves the conversation if its settings are old. */
  hold(run: AgyHookRun): void {
    const { current } = this;
    if (this.options.runner.isOutdated()) {
      this.park();
    }
    current.hold(run);
    this.wake();
  }

  park(): void {
    const { runner, turn, background } = this.options;
    const program = runner.leave();
    if (program !== undefined) {
      this.parked.set(program, this.current);
      this.current.park((): void => this.wake());
      this.current = new AgyBackground(background);
      turn.phase = "idle";
    }
  }

  hasWord(): boolean {
    return [...this.parked.values()].some((background) => background.hasWord());
  }

  /**
   * `agy` goes on with the word of a parked process, or reads it in what it is doing. A message that waited for the
   * parked process to stop goes to the next one, which reads the word before it.
   */
  wake(): void {
    const { turn, intake } = this.options;
    if (turn.phase === "idle" && intake.messages.length > 0) {
      this.told();
      turn.follow(turn.sayNext());
    } else if (!this.hasWord()) {
      this.retire();
    } else if (turn.phase === "idle") {
      this.told();
      turn.follow(turn.say({ text: WORD_CAME }));
    } else if (this.current.isHolding()) {
      this.told();
      this.current.goOn(LETS_END);
    }
  }

  told(): void {
    for (const background of this.parked.values()) {
      background.told();
    }
  }

  /** Ends each parked process that has nothing left to run or to tell. */
  retire(): void {
    for (const [program, background] of this.parked) {
      if (!(background.isAnythingRunning() || background.hasWord())) {
        this.parked.delete(program);
        program.kill();
      }
    }
  }

  /** `agy` says as it starts that all it ran was stopped, which is not so of what a parked process runs. */
  started(): void {
    const running = [...this.parked.values()].flatMap((background) => background.names());
    if (running.length > 0) {
      this.options.intake.tell({ text: stillRunningOf(running) });
    }
  }

  line(program: AgyProgram, line: AgyLine): void {
    if (line.kind === "ended") {
      this.parked.get(program)?.over(line.step);
    }
  }

  step(step: WakeupTranscriptStep): void {
    this.current.step(step);
    if (step.kind === "wakeup_message") {
      for (const background of this.parked.values()) {
        background.step(step);
      }
      this.retire();
    }
  }

  isParked(conversation: string): boolean {
    return [...this.parked.values()].some((background) => background.subagents.running.has(conversation));
  }

  /**
   * Takes a hook that a subagent runs, which names a conversation of its own; false for the conversation's own hook,
   * and for one of a process that ended (`isOver`).
   */
  hook(run: AgyHookRun, isOver: boolean): boolean {
    for (const background of this.parked.values()) {
      if (background.subagents.running.has(run.conversation)) {
        background.hook(run);
        this.retire();
        return true;
      }
    }
    if (isOver || run.conversation === this.options.runner.conversation) {
      return false;
    }
    this.current.hook(run);
    return true;
  }

  stopSubagent(conversation: string): boolean {
    return [this.current, ...this.parked.values()].some((background) =>
      background.subagents.stop(conversation),
    );
  }

  /** A parked process that ended by itself took what it ran with it. */
  exited(program: AgyProgram): void {
    const left = this.parked.get(program)?.names() ?? [];
    this.parked.delete(program);
    if (left.length > 0) {
      this.options.intake.tell({ text: endedWithAgyOf(left) });
    }
  }

  close(): void {
    for (const program of this.parked.keys()) {
      program.kill();
    }
    this.parked.clear();
  }
}

export { AgyHandOver };
