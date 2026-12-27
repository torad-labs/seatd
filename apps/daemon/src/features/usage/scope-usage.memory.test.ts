import { parseScopeName, type ScopeName } from "#kernel/scope-name.ts";
import {
  HELD_BYTES,
  scopeUsageContract,
  type UsageProgram,
  type UsageWorld,
} from "./scope-usage.contract.ts";
import { createScopeUsageMemory } from "./scope-usage.memory.ts";
import type { ScopeLeader, ScopeUse } from "./scope-usage.port.ts";

/** The pid the memory world's first leader gets. */
const FIRST_PID = 5000;
/** How much CPU time a busy scope adds each time the world lets a moment pass, in microseconds. */
const BUSY_USEC_PER_MOMENT = 100_000;

const IDLE: ScopeUse = {
  memoryBytes: 0,
  cpuUsec: 0,
  cpuUserUsec: 0,
  cpuSystemUsec: 0,
  tasks: 1,
  memoryHigh: undefined,
  memoryMax: undefined,
};

function scopeNamed(raw: string): ScopeName {
  const parsed = parseScopeName(raw);
  if (!parsed.ok) {
    throw new Error(`not a seat scope's id: ${raw}`);
  }
  return parsed.value;
}

/** What each program has its scope use, as the memory world lays it. */
function figuresOf(program: UsageProgram): ScopeUse {
  if (program === "holds") {
    return { ...IDLE, memoryBytes: HELD_BYTES };
  }
  if (program === "withChild") {
    return { ...IDLE, tasks: 2 };
  }
  return IDLE;
}

/** A scripted world over the memory usage: each program's scope reads what the world laid for it. */
function memoryWorld(): UsageWorld {
  const usage = createScopeUsageMemory();
  const busy: { scope: ScopeName; use: ScopeUse }[] = [];
  let made = 0;
  const leaderOf = (): ScopeLeader => {
    made += 1;
    return { pid: FIRST_PID + made, scope: scopeNamed(`seatd-spawn-usage-${made}.scope`) };
  };
  return {
    usage,
    start: (program: UsageProgram): Promise<ScopeLeader> => {
      const leader = leaderOf();
      usage.lay(leader.scope, figuresOf(program));
      if (program === "busy") {
        busy.push({ scope: leader.scope, use: figuresOf(program) });
      }
      return Promise.resolve(leader);
    },
    stranger: (): Promise<ScopeLeader> => Promise.resolve(leaderOf()),
    pass: (): Promise<void> => {
      for (const running of busy) {
        running.use = {
          ...running.use,
          cpuUsec: running.use.cpuUsec + BUSY_USEC_PER_MOMENT,
          cpuUserUsec: running.use.cpuUserUsec + BUSY_USEC_PER_MOMENT,
        };
        usage.lay(running.scope, running.use);
      }
      // A turn of the event loop, as time passing takes: the suite's waits stay ones a test timeout can end.
      return new Promise((resolve) => {
        setImmediate(resolve);
      });
    },
    end: (): Promise<void> => Promise.resolve(),
  };
}

scopeUsageContract("the memory usage", memoryWorld);
