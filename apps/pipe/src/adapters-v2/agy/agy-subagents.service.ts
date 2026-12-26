import type { AgyHookRun } from "./agy-pipe.types.ts";
import type { AgyAsks } from "./agy-pipe-asks.service.ts";

/* The subagents of a conversation, known by the hooks they run. Each has a conversation of its own. */

const STOPPED = "The user stopped this subagent.";

class AgySubagents {
  readonly running = new Set<string>();
  readonly stopping = new Set<string>();
  readonly asks: AgyAsks;

  constructor(asks: AgyAsks) {
    this.asks = asks;
  }

  /** `agy` cannot stop one from outside, so it is told to end at its next step. False when none runs by that name. */
  stop(conversation: string): boolean {
    if (!this.running.has(conversation)) {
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
  }

  /** How the subagent ended, when it is over with this hook, or that it is about to tell the conversation something. */
  hook(run: AgyHookRun): "done" | "stopped" | "reported" | undefined {
    const { conversation } = run;
    const isStopping = this.stopping.has(conversation);
    if (run.event === "Stop") {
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
