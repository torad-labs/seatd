import type { ProcessFacts } from "@seatd/host/process-facts.port";

/*
 * What a set of processes uses, added up (.dev/plans/macos-support, milestone 10): a host that keeps no grouping of a
 * seat's processes keeps no account of their use either, so session containment sums what each one uses now. CPU time
 * is the sum over the processes alive now, so it falls when one exits.
 */

/** What the processes use together: memory in bytes, CPU time in microseconds, threads. */
interface SummedUse {
  readonly memoryBytes: number;
  readonly cpuUsec: number;
  readonly cpuUserUsec: number;
  readonly cpuSystemUsec: number;
  readonly tasks: number;
}

const NOTHING: SummedUse = { memoryBytes: 0, cpuUsec: 0, cpuUserUsec: 0, cpuSystemUsec: 0, tasks: 0 };

/** The use of every process among `pids` that still lives; one that ended since it was found adds nothing. */
function summedUseOf(facts: ProcessFacts, pids: readonly number[]): SummedUse {
  let sum = NOTHING;
  for (const pid of pids) {
    const use = facts.use(pid);
    const threads = facts.threads(pid);
    if (use.kind === "known") {
      const { memoryBytes, cpuUserUsec, cpuSystemUsec } = use.value;
      let tasks = 1;
      if (threads.kind === "known") {
        tasks = threads.value.length;
      }
      sum = {
        memoryBytes: sum.memoryBytes + memoryBytes,
        cpuUsec: sum.cpuUsec + cpuUserUsec + cpuSystemUsec,
        cpuUserUsec: sum.cpuUserUsec + cpuUserUsec,
        cpuSystemUsec: sum.cpuSystemUsec + cpuSystemUsec,
        tasks: sum.tasks + tasks,
      };
    }
  }
  return sum;
}

export type { SummedUse };
export { NOTHING, summedUseOf };
