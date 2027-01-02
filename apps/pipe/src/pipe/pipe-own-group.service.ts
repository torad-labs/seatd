import type { ProcessFacts } from "@seatd/host/process-facts.port";
import type { ProcessSignals } from "@seatd/host/process-signals.port";
import type { OwnGroup } from "./pipe-run.types.ts";
import { runUntilDone } from "./pipe-stream-drain.service.ts";

/* The process group a launcher leads, asked of the host: nobody here remembers which processes the program started. */

/** A killed process is gone within a moment. One that started another as it was killed takes one more round. */
const ROUND_MS = 10;
/** Two seconds in all, past which a process is stuck in the system and no signal ends it. */
const ROUNDS = 200;

interface GroupHost {
  /** The launcher's own pid, and so the group's number when it leads one. */
  readonly pid: number;
  readonly facts: Pick<ProcessFacts, "fact" | "identity" | "inGroup">;
  readonly signals: Pick<ProcessSignals, "lifeOf" | "signal">;
  sleep(milliseconds: number): Promise<void>;
}

/** Kills who is in the group now, and answers how many there were. */
function killOthers({ pid, facts, signals }: GroupHost): number {
  const members = facts.inGroup(pid);
  if (members.kind !== "known") {
    throw new Error("the host does not say what is left of the launcher's process group");
  }
  const others = members.value.filter((member) => member !== pid);
  for (const other of others) {
    const life = signals.lifeOf(other);
    if (life.kind === "known") {
      signals.signal(life.value, "SIGKILL");
    }
  }
  return others.length;
}

/** The group this launcher leads, or undefined when it is in another's. */
function ownGroupOf(host: GroupHost): OwnGroup | undefined {
  const own = host.facts.fact(host.pid);
  if (own.kind !== "known" || own.value.group !== host.pid) {
    return undefined;
  }
  return {
    endOthers: () =>
      runUntilDone(ROUNDS, async (rounds: number) => {
        const left = killOthers(host);
        if (left === 0) {
          return { kind: "done" };
        }
        if (rounds === 0) {
          throw new Error(`${left} processes of the launcher's group did not end`);
        }
        await host.sleep(ROUND_MS);
        return { kind: "continue", next: rounds - 1 };
      }),
    isStartedBy(pid: number): boolean {
      const now = host.facts.identity(host.pid);
      return now.kind !== "known" || now.value.parent === pid;
    },
  };
}

export type { GroupHost };
export { ownGroupOf };
