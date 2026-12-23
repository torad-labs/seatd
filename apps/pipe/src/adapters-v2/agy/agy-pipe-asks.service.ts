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
    this.tell({
      kind: "ask",
      call,
      subagent,
      decide: (decision: AgyDecision): void => this.decide(call.id, decision),
    });
  }

  /** A call is decided once: a later answer finds nothing waiting. */
  decide(call: string, decision: AgyDecision): void {
    const run = this.waiting.get(call);
    this.waiting.delete(call);
    if (decision.kind === "deny") {
      run?.answer({ decision: "deny", reason: decision.reason });
    } else if (decision.input === undefined) {
      run?.answer({ decision: "allow" });
    } else {
      run?.answer({ decision: "allow", overwrite: decision.input });
    }
  }

  denyAll(reason: string): void {
    for (const call of [...this.waiting.keys()]) {
      this.decide(call, { kind: "deny", reason });
    }
  }
}

export { AgyAsks };
