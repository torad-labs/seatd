import { TERMINAL_WAIT_CAPABILITY } from "@seatd/holder-protocol/holder-protocol";
import type { Clock } from "@seatd/host/clock.port";
import type { ProcessFacts } from "@seatd/host/process-facts.port";
import type {
  LaunchBracket,
  LaunchedProcess,
  TerminalEvidence,
  TerminalWatch,
} from "./terminal-evidence.port.ts";
import type { TerminalWaitObservation } from "./terminal-wait.port.ts";

/*
 * Terminal evidence in memory, for the tests: whether a launched process waits for input on its own terminal is
 * scripted per pid, and the rest is what every evidence holds to. An observation reads the process through `facts`
 * and answers on a later turn, so a change in between makes it answer not waiting, as a real one does.
 */

interface MemoryWatchDeps {
  readonly launched: LaunchedProcess;
  readonly facts: ProcessFacts;
  readonly clock: Clock;
  /** The process's start when it was launched. */
  readonly original: string | undefined;
  isWaiting(): boolean;
}

function notWaiting(clock: Clock, reason: string): TerminalWaitObservation {
  return { sampledAt: clock.now(), cpuTicks: null, hasTerminalInputWait: false, reason };
}

/** The answer once the observation's turn has come, unless something changed in between. */
function answerOf(deps: MemoryWatchDeps, startIdentity: string): TerminalWaitObservation {
  const read = deps.facts.fact(deps.launched.pid);
  if (
    !deps.launched.isLive() ||
    read.kind !== "known" ||
    read.value.start !== startIdentity ||
    startIdentity !== deps.original
  ) {
    return notWaiting(deps.clock, "The live process identity could not be established.");
  }
  if (!deps.isWaiting()) {
    return notWaiting(deps.clock, "The process is scripted as not waiting on its own terminal.");
  }
  return {
    sampledAt: deps.clock.now(),
    cpuTicks: read.value.cpuTicks,
    hasTerminalInputWait: true,
    reason: "The memory evidence was scripted to see an input wait on the owned terminal.",
  };
}

function watchOf(deps: MemoryWatchDeps): TerminalWatch {
  let generation = 0;
  return {
    invalidate: (): void => {
      generation += 1;
    },
    close: (closeTerminal: () => void): Promise<void> => {
      closeTerminal();
      return Promise.resolve();
    },
    observe: async (startIdentity: string): Promise<TerminalWaitObservation> => {
      const version = generation;
      await Promise.resolve();
      if (version !== generation) {
        return notWaiting(deps.clock, "Terminal activity changed during observation.");
      }
      return answerOf(deps, startIdentity);
    },
  };
}

export interface TerminalEvidenceMemory extends TerminalEvidence {
  /** Scripts whether the process `pid` waits for input on its own terminal. A launched process starts not waiting. */
  setWaiting(pid: number, isWaiting: boolean): void;
}

export function createTerminalEvidenceMemory(deps: {
  readonly facts: ProcessFacts;
  readonly clock: Clock;
}): TerminalEvidenceMemory {
  const waiting = new Set<number>();
  return {
    capabilities: [TERMINAL_WAIT_CAPABILITY],
    setWaiting: (pid: number, isWaiting: boolean): void => {
      if (isWaiting) {
        waiting.add(pid);
      } else {
        waiting.delete(pid);
      }
    },
    begin: (): Promise<LaunchBracket> =>
      Promise.resolve({
        launched: (launched: LaunchedProcess): TerminalWatch => {
          const read = deps.facts.fact(launched.pid);
          let original: string | undefined;
          if (read.kind === "known") {
            original = read.value.start;
          }
          return watchOf({
            launched,
            facts: deps.facts,
            clock: deps.clock,
            original,
            isWaiting: (): boolean => waiting.has(launched.pid),
          });
        },
        abandoned: (): void => undefined,
      }),
  };
}
