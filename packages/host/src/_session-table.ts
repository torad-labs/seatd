import {
  createProcessFactsMemory,
  type MemoryProcess,
  type ProcessFactsMemory,
} from "./process-facts.memory.ts";
import type { ProcessFact } from "./process-facts.port.ts";
import { parseProcessStart } from "./process-start.ts";
import { SCOPE_GROUP_VARIABLE, SCOPE_VARIABLE } from "./scope-variables.ts";

/*
 * A scripted process table for session containment's tests (.dev/plans/macos-support, milestone 10): processes put by
 * pid, parent, terminal and placement, over the memory ProcessFacts.
 */

/** The table's first process, every orphan's parent: the init of the table. */
const INIT = 1;
const FIRST_START = 100;

/** One process a test puts: its parent, its terminal (0: none), and its scope, or an environment it hides. */
interface Scripted {
  readonly pid: number;
  readonly parent?: number;
  readonly terminal?: number;
  /** It leads its session, as the process a terminal was opened for does. */
  readonly isSessionLeader?: boolean;
  /** The scope its variable names; undefined for an environment that carries none. */
  readonly scope?: string;
  /** The group its variable names, for a seat in one. */
  readonly group?: string;
  /** Its environment cannot be read, as a restricted binary's on macOS. */
  readonly isHidden?: boolean;
  /** Only its identity can be read, and it is not listed as the user's, as a setuid program or root's on macOS. */
  readonly isForeign?: boolean;
  readonly use?: MemoryProcess["use"];
}

interface SessionTable {
  readonly facts: ProcessFactsMemory;
  put(scripted: Scripted): void;
  /** Gives `pid` another start, as a pid the host handed to another process. */
  restart(pid: number): void;
}

function startOf(count: number): ProcessFact["start"] {
  const start = parseProcessStart(String(FIRST_START + count));
  if (start === undefined) {
    throw new Error("the table's clock gave no start");
  }
  return start;
}

function createSessionTable(): SessionTable {
  const facts = createProcessFactsMemory();
  let made = 0;
  const factOf = (scripted: Scripted): ProcessFact => {
    made += 1;
    const terminal = scripted.terminal ?? 0;
    return {
      pid: scripted.pid,
      start: startOf(made),
      parent: scripted.parent ?? INIT,
      group: scripted.pid,
      terminal,
      foregroundGroup: 0,
      isSessionLeader: scripted.isSessionLeader === true,
      run: "sleeping",
      cpuTicks: 0,
      command: "scripted",
    };
  };
  const scripts = new Map<number, Scripted>();
  const put = (scripted: Scripted): void => {
    scripts.set(scripted.pid, scripted);
    const environment: Record<string, string> = {};
    if (scripted.scope !== undefined) {
      environment[SCOPE_VARIABLE] = scripted.scope;
    }
    if (scripted.group !== undefined) {
      environment[SCOPE_GROUP_VARIABLE] = scripted.group;
    }
    let unreadable: MemoryProcess["unreadable"] = [];
    if (scripted.isForeign === true) {
      unreadable = ["fact", "children", "environment"];
    } else if (scripted.isHidden === true) {
      unreadable = ["environment"];
    }
    const holds: MemoryProcess = { environment, unreadable, isOtherUser: scripted.isForeign === true };
    if (scripted.use !== undefined) {
      facts.put(factOf(scripted), { ...holds, use: scripted.use });
      return;
    }
    facts.put(factOf(scripted), holds);
  };
  put({ pid: INIT, parent: 0, isHidden: true });
  return {
    facts,
    put,
    restart: (pid: number): void => {
      const scripted = scripts.get(pid);
      if (scripted !== undefined) {
        put(scripted);
      }
    },
  };
}

export type { Scripted, SessionTable };
export { createSessionTable, INIT };
