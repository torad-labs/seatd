import { TERMINAL_WAIT_CAPABILITY } from "@seatd/holder-protocol/holder-protocol";
import type { ProcessFacts } from "@seatd/host/process-facts.port";
import type {
  LaunchBracket,
  LaunchedProcess,
  TerminalEvidence,
  TerminalWatch,
} from "#features/terminals/terminal-evidence.port.ts";
import { terminalAllocation, terminalMasters, withinAllocation } from "./terminal-allocation.adapter.ts";
import { createTerminalWait } from "./terminal-wait.adapter.ts";

/*
 * Linux's terminal evidence, over /proc (20-terminal-holder.md, section 4). Bun gives the holder no terminal master's
 * descriptor, so a bracket lists the holder's own terminal masters in /proc/self/fdinfo before the launch and again
 * after it: the one terminal it added is the launch's, and its peer is the device the input-wait proof compares.
 * Brackets run one at a time, so the difference is one launch's, and a terminal closes only between them: a master
 * closed inside a bracket frees its descriptor and pty index, which the bracketed launch takes, so its terminal adds
 * no new key and it would never be proven (milestone 06's status: 2 to 6 of 200 launches under churn).
 */

type Masters = Awaited<ReturnType<typeof terminalMasters>>;

/**
 * The turn of the bracket or close in progress. The descriptor table a bracket compares is the whole process's, so
 * the lane is the process's too: two evidences in one process, as concurrent tests make, would otherwise see each
 * other's terminals in their difference and prove nothing.
 */
let lane = Promise.resolve();

/** Waits for every bracket and close before it, and answers the release of its own turn. */
async function takeTurn(): Promise<() => void> {
  const previous = lane;
  const turn = Promise.withResolvers<void>();
  lane = turn.promise;
  await previous;
  return turn.resolve;
}

/** Closes a terminal between brackets. */
async function closeBetweenBrackets(closeTerminal: () => void): Promise<void> {
  const release = await takeTurn();
  try {
    closeTerminal();
  } finally {
    release();
  }
}

function bracketOf(
  facts: ProcessFacts,
  options: { readonly before: Masters; release(): void },
): LaunchBracket {
  return {
    launched: (launchedProcess: LaunchedProcess): TerminalWatch => {
      const allocation = withinAllocation(terminalAllocation(options.before)).finally(() =>
        options.release(),
      );
      const start = facts.fact(launchedProcess.pid);
      let original: string | undefined;
      if (start.kind === "known") {
        original = start.value.start;
      }
      return {
        ...createTerminalWait({ process: launchedProcess, facts, original, allocation }),
        close: closeBetweenBrackets,
      };
    },
    abandoned: (): void => options.release(),
  };
}

/** The evidence a Linux holder proves terminal input waits with, reading each process through `facts`. */
export function createProcfsTerminalEvidence(options: { readonly facts: ProcessFacts }): TerminalEvidence {
  const { facts } = options;
  return {
    capabilities: [TERMINAL_WAIT_CAPABILITY],
    begin: async (): Promise<LaunchBracket> => {
      const release = await takeTurn();
      const beforeOutcome = await withinAllocation(terminalMasters());
      let before: Masters;
      if (beforeOutcome.kind === "ok") {
        before = beforeOutcome.value;
      }
      return bracketOf(facts, { before, release });
    },
  };
}
