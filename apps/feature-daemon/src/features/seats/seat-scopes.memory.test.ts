import type { ScopeName } from "#kernel/scope-name.ts";
import {
  type Program,
  type ScopeWorld,
  type StartedProgram,
  seatScopesContract,
} from "./seat-scopes.contract.ts";
import { createSeatScopesMemory, NO_CAP_HELD } from "./seat-scopes.memory.ts";
import type { ScopeLaunch } from "./seat-scopes.port.ts";

/** The pid the memory world's first process gets. */
const FIRST_PID = 3000;
/** Far more scans than any test makes, so the unanswerable scopes never answer. */
const NEVER = 1_000_000;

/**
 * A scripted world over the memory scopes: a started program is two pids placed in its scope, and a process is gone
 * once its scope is not running. The memory scopes hold no cap, so the suite's cap cases are not run on them.
 */
function memoryWorld(): ScopeWorld {
  const scopes = createSeatScopesMemory({ isCapping: true, capabilities: NO_CAP_HELD });
  const unanswerable = createSeatScopesMemory({ isCapping: true, capabilities: NO_CAP_HELD });
  unanswerable.failNextScans(NEVER);
  const scopeOfPid = new Map<number, ScopeName>();
  const pids = { last: FIRST_PID };
  const nextPid = (): number => {
    pids.last += 1;
    return pids.last;
  };
  const isRunning = (pid: number): boolean => {
    const scope = scopeOfPid.get(pid);
    return scope !== undefined && scopes.running.includes(scope);
  };
  return {
    scopes,
    membership: scopes.membership,
    otherRoot: createSeatScopesMemory({ isCapping: true, capabilities: NO_CAP_HELD }),
    unanswerable,
    // The memory scopes are the host's own table, which a daemon restarted finds as it was.
    again: () => scopes,
    limits: { memoryMax: "67108864", tasksMax: 16, stopTimeoutSeconds: 1 },
    underMebibytes: 8,
    overMebibytes: 256,
    start: (launch: ScopeLaunch, program: Program): Promise<StartedProgram> => {
      const started = { leader: nextPid(), child: nextPid() };
      // A child started through a second scope's launch is in that scope alone.
      let childScope = launch.scope;
      if (program.kind === "nests") {
        childScope = program.inner.scope;
      }
      scopeOfPid.set(started.leader, launch.scope);
      scopeOfPid.set(started.child, childScope);
      scopes.enter(childScope, [started.child]);
      return Promise.resolve(started);
    },
    isGone: (pid: number): Promise<boolean> => Promise.resolve(!isRunning(pid)),
    isRunning: (leader: number): Promise<boolean> => Promise.resolve(isRunning(leader)),
    now: (): number => 0,
    end: (): Promise<void> => Promise.resolve(),
  };
}

seatScopesContract("the memory scopes", memoryWorld, { canHoldCaps: false });
