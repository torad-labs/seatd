import type { WakeupTranscriptStep } from "../../acp/acp.types.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { wakeupReportOf } from "../../acp/acp-wakeup-message.policy.ts";
import { LETS_END } from "./agy-hook-answers.policy.ts";
import type { AgyHookRun, AgyPipeDeps } from "./agy-pipe.types.ts";
import type { AgyAsks } from "./agy-pipe-asks.service.ts";
import type { AgyOutput } from "./agy-pipe-output.service.ts";
import { AgySubagents, SUBAGENT_STOPPED } from "./agy-subagents.service.ts";

/*
 * What a conversation left running in the background, and the word of it that `agy` has yet to read. `agy` writes one
 * message for each task that ends and for each thing a subagent tells it, and reads them before its next model call.
 * While its `Stop` hook waits it reads nothing, so it is let go as soon as there is something to read, and only then:
 * let go with nothing to read, it runs no hook that could give it a message until the next task ends (agy 1.6.3).
 */

interface AgyBackgroundOptions extends Pick<AgyPipeDeps, "commandEnds" | "log"> {
  readonly asks: AgyAsks;
  readonly output: AgyOutput;
  /** Takes in what is heard here in its order. */
  take(next: () => void): void;
}

class AgyBackground {
  readonly options: AgyBackgroundOptions;
  readonly subagents: AgySubagents;
  /** The task each step left running, by the step. */
  readonly running = new Map<number, string>();
  /** Whose word `agy` has yet to read: a task's, or a subagent's conversation's. */
  #unread: readonly string[] = [];
  /** The `Stop` hook `agy` waits in. */
  #held: AgyHookRun | undefined;
  /** Another `agy` has the conversation (`agy-hand-over.service.ts`). */
  #isParked: boolean;

  constructor(options: AgyBackgroundOptions) {
    this.options = options;
    this.subagents = new AgySubagents(options.asks);
    this.#isParked = false;
  }

  isHolding(): boolean {
    return this.#held !== undefined;
  }

  /**
   * A command left running holds `agy`'s pipe back: it writes nothing of any later step until that command is over, so
   * a reply would come whole, from the transcript, once it is finished (agy 1.6.4). Beside a subagent that is put up
   * with, as no other process can speak to it or end it.
   */
  isPipeHeldBack(): boolean {
    return this.running.size > 0 && this.subagents.running.size === 0;
  }

  isAnythingRunning(): boolean {
    return this.running.size > 0 || this.subagents.running.size > 0;
  }

  isAnythingLeft(): boolean {
    return this.isHolding() || this.isAnythingRunning();
  }

  /** `agy` would stop with work left. It waits in that hook until it has something to go on with. */
  hold(run: AgyHookRun): void {
    this.#held = run;
    if (this.#unread.length > 0) {
      this.goOn(LETS_END);
    }
  }

  /** What still runs, by the names `agy` gave it. */
  names(): readonly string[] {
    return this.namesBut(() => false);
  }

  /** The same without each task that `isOver`. A subagent goes on after what it tells the conversation. */
  namesBut(isOver: (task: string) => boolean): readonly string[] {
    return [...[...this.running.values()].filter((task) => !isOver(task)), ...this.subagents.running];
  }

  /** From here on `agy` stays in its hook, and another reads the word of what ends; whose word that may be. */
  park(): readonly string[] {
    this.#isParked = true;
    return [...this.names(), ...this.#unread];
  }

  /** The process ended, and with it whoever would do as the hook it waited in is answered. */
  letGo(): void {
    this.#held?.answer(LETS_END);
    this.#held = undefined;
  }

  /** Lets `agy` go on when it waits. It reads all there is first. */
  goOn(answer: JsonRecord): void {
    const held = this.#held;
    if (held !== undefined && !this.#isParked) {
      this.#held = undefined;
      this.#unread = [];
      held.answer(answer);
    }
  }

  /** `agy` ended, and with it all it ran. */
  lost(): void {
    this.#held = undefined;
    this.#unread = [];
    this.running.clear();
    this.subagents.lost();
  }

  /** A hook that a subagent runs. */
  hook(run: AgyHookRun): void {
    if (run.event === "PreInvocation" || run.event === "Stop") {
      this.subagents.callsOver(run.conversation);
    }
    const ending = this.subagents.hook(run);
    if (ending === "stopped") {
      this.options.output.stopped(run.conversation, SUBAGENT_STOPPED);
    }
    if (ending === "reported") {
      this.#said(run.conversation);
    } else if (ending !== undefined && !this.isAnythingRunning()) {
      this.goOn(LETS_END);
    }
  }

  step(step: WakeupTranscriptStep): void {
    if (step.kind === "wakeup_message") {
      this.#read(step);
    } else if (step.kind === "tool_result" && step.status === "RUNNING") {
      this.#left(step.stepIndex, step.backgroundTaskId);
    } else if (step.kind === "tool_result" && step.stepIndex !== undefined) {
      this.subagents.over(step.stepIndex, step.status === "DONE");
    }
  }

  /**
   * The step is over, and with it the task it left. With no step named it is the earliest that left one running: the
   * pipe says nothing of any later step before that one is over.
   */
  over(named: number | undefined): void {
    const step = named ?? Math.min(...this.running.keys());
    const task = this.running.get(step);
    if (task !== undefined) {
      this.running.delete(step);
      this.#said(task);
    }
  }

  /** The step left a task running. The pipe tells its end only once every step before it is over. */
  #left(step: number | undefined, task: string | undefined): void {
    if (step === undefined || task === undefined) {
      return;
    }
    this.running.set(step, task);
    const { output, take, commandEnds, log } = this.options;
    const call = output.calls.get(step);
    if (call !== undefined) {
      commandEnds(call).then((hasEnded): void => {
        if (hasEnded) {
          take(() => this.over(step));
        }
      }, log);
    }
  }

  /** `agy` has word to read from `name`. */
  #said(name: string): void {
    this.#unread = [...this.#unread, name];
    this.goOn(LETS_END);
  }

  /** `agy` read a message. */
  #read(message: Extract<WakeupTranscriptStep, { readonly kind: "wakeup_message" }>): void {
    const report = wakeupReportOf(message);
    if (report.kind !== "exit" && report.kind !== "report") {
      return;
    }
    const at = this.#unread.indexOf(report.name);
    this.#unread = this.#unread.filter((_, index) => index !== at);
    for (const [step, task] of this.running) {
      if (task === report.name) {
        this.running.delete(step);
      }
    }
  }
}

export type { AgyBackgroundOptions };
export { AgyBackground };
