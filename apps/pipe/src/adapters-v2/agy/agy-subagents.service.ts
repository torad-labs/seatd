import type { AgyHookRun } from "./agy-pipe.types.ts";
import type { AgyAsks } from "./agy-pipe-asks.service.ts";

/* The subagents of a conversation, known by the hooks they run. Each has a conversation of its own. */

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
    return true;
  }

  /** Whether the subagent is over with this hook. */
  hook(run: AgyHookRun): boolean {
    const { conversation } = run;
    const isStopping = this.stopping.has(conversation);
    if (run.event === "Stop") {
      run.answer({ decision: "" });
      this.stopping.delete(conversation);
      return run.isIdle && this.running.delete(conversation);
    }
    this.running.add(conversation);
    if (run.event === "PreToolUse" && isStopping) {
      run.answer({ decision: "deny", reason: "The user stopped this subagent." });
    } else if (run.event === "PreToolUse") {
      this.asks.ask(run, conversation);
    } else if (isStopping) {
      run.answer({ terminationBehavior: "terminate" });
    } else {
      run.answer({});
    }
    return false;
  }
}

export { AgySubagents };
