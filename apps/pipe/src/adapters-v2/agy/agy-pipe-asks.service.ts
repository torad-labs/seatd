import type { AgyDecision, AgyEvent, AgyHookRun } from "./agy-pipe.types.ts";

/* The calls `agy` waits for leave to run, each held in its hook until it is decided. */

class AgyAsks {
  readonly waiting = new Map<string, AgyHookRun>();
  readonly tell: (event: AgyEvent) => void;

  constructor(tell: (event: AgyEvent) => void) {
    this.tell = tell;
  }

  ask(run: AgyHookRun, subagent: string | undefined): void {
    const { call } = run;
    if (call === undefined) {
      run.answer({ decision: "deny", reason: "The call could not be read, so it was not run." });
      return;
    }
    this.waiting.set(call.id, run);
    this.tell({ kind: "ask", call, subagent });
    const gone = (): void => this.withdraw(call.id, run);
    run.gone.then(gone, gone);
  }

  /** Nothing when the call was decided, or `agy` asked about it anew. */
  withdraw(call: string, run: AgyHookRun): void {
    if (this.waiting.get(call) === run) {
      this.waiting.delete(call);
      this.tell({ kind: "withdrawn", id: call });
    }
  }

  /** Answers the hook of the call, which waited until now; nothing when it is decided already. */
  decide(call: string, decision: AgyDecision): AgyHookRun | undefined {
    const run = this.waiting.get(call);
    this.waiting.delete(call);
    if (decision.kind === "allow") {
      run?.answer({ decision: "allow" });
    } else {
      // A refusal's reason is what `agy` reads as the call's result, so a question is answered by one too.
      run?.answer({ decision: "deny", reason: decision.text });
    }
    return run;
  }

  /** Refuses the calls of a subagent that is to end, and nobody is asked of them any more. */
  refuseOf(subagent: string, reason: string): void {
    for (const [call, run] of [...this.waiting]) {
      if (run.conversation === subagent) {
        run.answer({ decision: "deny", reason });
        this.withdraw(call, run);
      }
    }
  }

  /** The process that asked ended, and with it every call but those `isKept` says another process asked. */
  lost(isKept: (conversation: string) => boolean): void {
    for (const [call, run] of this.waiting) {
      if (!isKept(run.conversation)) {
        this.waiting.delete(call);
      }
    }
  }

  denyAll(text: string): void {
    for (const call of [...this.waiting.keys()]) {
      this.decide(call, { kind: "deny", text });
    }
  }
}

export { AgyAsks };
