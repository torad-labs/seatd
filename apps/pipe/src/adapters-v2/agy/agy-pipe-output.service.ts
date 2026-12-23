import type { TurnUsage, WakeupTranscriptStep } from "../../acp/acp.types.ts";
import type { AgyCall, AgyEvent, AgyLine } from "./agy-pipe.types.ts";

/*
 * What `agy` did, told once and in order from its two accounts. The pipe streams a reply as it is written, but holds
 * every later step back while an earlier one runs, as a command left in the background does. The transcript has each
 * step whole when it ends, with the thinking and the results the pipe leaves out. A step is told from whichever has it
 * first, and what the other then adds is only what was not told.
 */

type Step = WakeupTranscriptStep;
type ResultStep = Extract<Step, { readonly kind: "tool_result" }>;
const FAILURES: ReadonlyMap<string, "failed" | "cancelled"> = new Map([
  ["ERROR", "failed"],
  ["CANCELLED", "cancelled"],
]);

class AgyOutput {
  /** How much of each reply was told, by its step. */
  readonly told = new Map<number, number>();
  readonly calls = new Map<number, string>();
  readonly answered = new Set<number>();
  /** Steps whose work goes on after the turn that began it. */
  readonly background = new Set<number>();
  /** What the newest model call used, which is how full the conversation is. */
  usage: TurnUsage | undefined;
  tell: (event: AgyEvent) => void;

  constructor(tell: (event: AgyEvent) => void) {
    this.tell = tell;
  }

  /** Whether work left running in the background is over with this line. */
  line(line: Extract<AgyLine, { readonly kind: "text" | "ended" }>): boolean {
    if (line.kind === "ended") {
      return this.background.delete(line.step);
    }
    const told = this.told.get(line.step);
    // The transcript told this reply whole already: these are its words again.
    if (told !== Number.POSITIVE_INFINITY) {
      this.told.set(line.step, (told ?? 0) + line.text.length);
      this.tell({ kind: "text", text: line.text });
    }
    return false;
  }

  call(call: AgyCall, step: number): void {
    this.calls.set(step, call.id);
    this.tell({ kind: "call", call });
  }

  step(step: Step): void {
    const { stepIndex } = step;
    if (stepIndex === undefined) {
      return;
    }
    if (step.kind === "planner") {
      this.reply(step, stepIndex);
    } else if (step.kind === "tool_result") {
      this.result(step, stepIndex);
    }
  }

  reply(step: Extract<Step, { readonly kind: "planner" }>, index: number): void {
    const told = this.told.get(index) ?? 0;
    this.told.set(index, Number.POSITIVE_INFINITY);
    this.usage = step.usage ?? this.usage;
    if (step.isDiscarded === true) {
      return;
    }
    // Thinking comes before the words it led to, so once those are shown it has no place left.
    if (told === 0 && step.thinking.length > 0) {
      this.tell({ kind: "thinking", text: step.thinking });
    }
    if (step.content.length > told) {
      this.tell({ kind: "text", text: step.content.slice(told) });
    }
  }

  result(step: ResultStep, index: number): void {
    if (step.status === "RUNNING") {
      if (step.backgroundTaskId === undefined) {
        return;
      }
      this.background.add(index);
    }
    const id = this.calls.get(index);
    if (id === undefined || this.answered.has(index)) {
      return;
    }
    this.answered.add(index);
    this.tell({ kind: "result", id, status: FAILURES.get(step.status) ?? "completed", text: step.content });
  }
}

export { AgyOutput };
