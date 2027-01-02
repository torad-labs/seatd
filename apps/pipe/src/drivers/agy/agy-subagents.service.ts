import { subagentKillTargetOf } from "../../acp/acp-task-cards.policy.ts";
import type { AgyCall, AgyHookRun } from "./agy-pipe.types.ts";
import type { AgyAsks } from "./agy-pipe-asks.service.ts";

/*
 * The subagents of a conversation, known by the hooks they run. Each has a conversation of its own. One that `agy`
 * kills with its own tool runs no hook of its end, so that end is read from the result of the kill (agy 1.6.4).
 */

const STOPPED = "The user stopped this subagent.";

class AgySubagents {
  readonly running = new Set<string>();
  readonly stopping = new Set<string>();
  /** Every one that ran a hook, over or not. */
  readonly seen = new Set<string>();
  /** Whom each call of `agy`'s kill tool names, by the call's step. */
  readonly kills = new Map<number, readonly string[] | "all">();
  readonly asks: AgyAsks;

  constructor(asks: AgyAsks) {
    this.asks = asks;
  }

  /**
   * Has it end at its next step. False when none runs by that name; one that `agy` started and that has yet to run its
   * first hook ends there.
   */
  stop(conversation: string): boolean {
    if (!this.running.has(conversation)) {
      if (!this.seen.has(conversation)) {
        this.stopping.add(conversation);
      }
      return false;
    }
    this.stopping.add(conversation);
    this.asks.refuseOf(conversation, STOPPED);
    return true;
  }

  /** `agy` tells no result of a subagent's call: that it takes its next step, or ended, says its calls are over. */
  callsOver(conversation: string): void {
    this.asks.tell({ kind: "calls_over", subagent: conversation });
  }

  /** The process ended, and every subagent with it. */
  lost(): void {
    for (const conversation of this.running) {
      this.callsOver(conversation);
    }
    this.running.clear();
    this.stopping.clear();
    this.kills.clear();
  }

  /** `agy` was let make a call: one that kills subagents ends them once it has its result. */
  called(call: AgyCall, step: number): void {
    const target = subagentKillTargetOf({ name: call.name }, call.input);
    if (target !== undefined) {
      this.kills.set(step, target);
    }
  }

  /** The call at the step is over. */
  over(step: number, isDone: boolean): void {
    const target = this.kills.get(step);
    this.kills.delete(step);
    if (target === undefined || !isDone) {
      return;
    }
    let killed = target;
    if (killed === "all") {
      killed = [...this.running];
    }
    for (const conversation of killed) {
      this.callsOver(conversation);
      this.running.delete(conversation);
      this.stopping.delete(conversation);
    }
  }

  /** A spawn can be recorded before the first child hook or after its last. */
  started(conversation: string): void {
    if (!this.seen.has(conversation)) {
      this.seen.add(conversation);
      this.running.add(conversation);
    }
  }

  /** How the subagent ended, when it is over with this hook, or that it is about to tell the conversation something. */
  hook(run: AgyHookRun): "done" | "stopped" | "reported" | undefined {
    const { conversation } = run;
    const isStopping = this.stopping.has(conversation);
    if (run.event === "Stop") {
      this.seen.add(conversation);
      run.answer({ decision: "" });
      if (!(run.isIdle && this.running.delete(conversation))) {
        return undefined;
      }
      this.stopping.delete(conversation);
      if (isStopping) {
        return "stopped";
      }
      return "done";
    }
    this.running.add(conversation);
    this.seen.add(conversation);
    if (run.event === "PreToolUse" && isStopping) {
      run.answer({ decision: "deny", reason: STOPPED });
    } else if (run.event === "PreToolUse") {
      this.asks.ask(run, conversation);
      if (run.call?.name === "send_message" && run.call.input.Recipient === run.root) {
        return "reported";
      }
    } else if (isStopping) {
      run.answer({ terminationBehavior: "terminate" });
    } else {
      run.answer({});
    }
    return undefined;
  }
}

export { AgySubagents, STOPPED as SUBAGENT_STOPPED };
