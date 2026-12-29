import { createManualClock } from "@seatd/host/manual-clock.memory";
import { createProcessFactsMemory } from "@seatd/host/process-facts.memory";
import type { ProcessFact } from "@seatd/host/process-facts.port";
import { parseProcessStart } from "@seatd/host/process-start";
import {
  type EvidenceWorld,
  type ProgramKind,
  terminalEvidenceContract,
  type WorldTerminal,
} from "./terminal-evidence.contract.ts";
import { createTerminalEvidenceMemory } from "./terminal-evidence.memory.ts";

/** The memory world's first pid, the wall time its clock starts at, and its terminal's device number. */
const FIRST_PID = 7100;
const STARTED_AT = 1_700_000_000_000;
const TERMINAL = 34_816;
/** The CPU time a launched program has used. */
const CPU_TICKS = 3;

/** A scripted world: each program is a fact in a memory process table, and only one at its prompt waits. */
function memoryWorld(): EvidenceWorld {
  const facts = createProcessFactsMemory();
  const clock = createManualClock(STARTED_AT);
  const evidence = createTerminalEvidenceMemory({ facts, clock });
  let nextPid = FIRST_PID;
  return {
    evidence,
    facts,
    launch: async (kind: ProgramKind): Promise<WorldTerminal> => {
      nextPid += 1;
      const pid = nextPid;
      const start = parseProcessStart(String(pid));
      if (start === undefined) {
        throw new Error("the world gave no start");
      }
      let run: ProcessFact["run"] = "sleeping";
      if (kind === "computing") {
        run = "running";
      }
      facts.put({
        pid,
        start,
        parent: 1,
        group: pid,
        terminal: TERMINAL,
        foregroundGroup: pid,
        isSessionLeader: false,
        run,
        cpuTicks: CPU_TICKS,
        command: kind,
      });
      let isLive = true;
      const bracket = await evidence.begin();
      const watch = bracket.launched({ pid, isLive: (): boolean => isLive });
      evidence.setWaiting(pid, kind === "at-prompt");
      return {
        pid,
        watch,
        end: (): Promise<void> => {
          isLive = false;
          facts.remove(pid);
          return Promise.resolve();
        },
      };
    },
    pass: (ms: number): Promise<void> => {
      clock.advance(ms);
      return Promise.resolve();
    },
    nowMs: (): number => clock.monotonicMs(),
  };
}

terminalEvidenceContract("the memory evidence", memoryWorld);
