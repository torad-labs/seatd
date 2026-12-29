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
const NOTHING_SPENT: TurnUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheCreationInputTokens: 0,
  cacheReadInputTokens: 0,
};
const FAILURES: ReadonlyMap<string, "failed" | "cancelled"> = new Map([
  ["ERROR", "failed"],
  ["CANCELLED", "cancelled"],
]);

class AgyOutput {
  /** How much of each reply was told, by its step. */
  readonly told = new Map<number, number>();
  readonly calls = new Map<number, string>();
  readonly answered = new Set<number>();
  /** Only the owner named by the hook may interrupt a shell with the turn. A detached task has its own Stop. */
  readonly owners = new Map<number, string>();
  /** The call that started each subagent, by the subagent's conversation. */
  readonly spawns = new Map<string, string>();
  /** What the turn's model calls used so far. */
  spent: TurnUsage = NOTHING_SPENT;
  /** Whether a line was lost: until the transcript is read on, a reply is told from there alone, which has it all. */
  isGapped: boolean;
  tell: (event: AgyEvent) => void;

  constructor(tell: (event: AgyEvent) => void) {
    this.isGapped = false;
    this.tell = tell;
  }

  /** What the turn that ends used. */
  takeSpent(): TurnUsage {
    const { spent } = this;
    this.spent = NOTHING_SPENT;
    return spent;
  }

  /** The calls with no result yet that hold the turn. */
  openCalls(owner: string | undefined): readonly string[] {
    if (owner === undefined) {
      return [];
    }
    const calls: string[] = [];
    for (const [step, process] of this.owners) {
      const call = this.calls.get(step);
      if (process === owner && call !== undefined && !this.answered.has(step)) {
        calls.push(call);
      }
    }
    this.owners.clear();
    return calls;
  }

  /** The call is over with `text`, whatever is recorded of it later. */
  settle(call: string, step: number | undefined, text: string): void {
    if (step !== undefined) {
      this.owners.delete(step);
      this.answered.add(step);
    }
    this.tell({ kind: "result", id: call, status: "completed", text });
  }

  /** The subagent of that conversation was stopped: the call that started it is over with `text`. */
  stopped(conversation: string, text: string): void {
    const id = this.spawns.get(conversation);
    if (id !== undefined) {
      this.tell({ kind: "result", id, status: "cancelled", text });
    }
  }

  line(line: Extract<AgyLine, { readonly kind: "text" }>): void {
    if (this.isGapped) {
      return;
    }
    const told = this.told.get(line.step);
    // The transcript told this reply whole already: these are its words again.
    if (told !== Number.POSITIVE_INFINITY) {
      this.told.set(line.step, (told ?? 0) + line.text.length);
      this.tell({ kind: "text", text: line.text });
    }
  }

  call(call: AgyCall, step: number, owner?: string): void {
    this.owners.delete(step);
    if (owner !== undefined) {
      this.owners.set(step, owner);
    }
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
    if (step.usage !== undefined) {
      this.spend(step.usage);
    }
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

  spend(usage: TurnUsage): void {
    const { spent } = this;
    this.spent = {
      inputTokens: spent.inputTokens + usage.inputTokens,
      outputTokens: spent.outputTokens + usage.outputTokens,
      cacheCreationInputTokens: spent.cacheCreationInputTokens + usage.cacheCreationInputTokens,
      cacheReadInputTokens: spent.cacheReadInputTokens + usage.cacheReadInputTokens,
    };
    this.tell({ kind: "usage", usage });
  }

  result(step: ResultStep, index: number): void {
    if (step.status === "RUNNING" && step.backgroundTaskId === undefined) {
      return;
    }
    const id = this.calls.get(index);
    if (id === undefined || this.answered.has(index)) {
      return;
    }
    this.owners.delete(index);
    this.answered.add(index);
    if (step.subagentConversationId !== undefined) {
      this.spawns.set(step.subagentConversationId, id);
    }
    this.tell({ kind: "result", id, status: FAILURES.get(step.status) ?? "completed", text: step.content });
  }
}

export { AgyOutput };
