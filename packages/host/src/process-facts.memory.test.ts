import { expect, test } from "bun:test";
import { createSessionTable } from "./_session-table.ts";
import { processFactsContract } from "./process-facts.contract.ts";
import { createProcessFactsMemory, type MemoryProcess } from "./process-facts.memory.ts";
import type { ProcessFact } from "./process-facts.port.ts";
import { parseProcessStart } from "./process-start.ts";
import type { ProcessWorld, WorldChild, WorldChildKind } from "./process-world.types.ts";

/** The pid the memory world's first child gets, and one no child gets. */
const FIRST_PID = 1000;
const NO_SUCH_PID = 999_999;
/** The device number the memory world's terminal has. */
const TERMINAL = 34_816;
/** The contract's CPU unit, in ms. */
const TICK_MS = 10;
/** The world's first process, every child's parent: the init of the table, whose environment no one may read. */
const INIT = 1;
const FILE_DEVICE = 2049n;
const WRITING_DESCRIPTOR = 3;
const READING_DESCRIPTOR = 4;
const VARIABLE = "SEATD_WORLD_VARIABLE";
/** What the holding child holds, 64 MiB, and the microseconds of one CPU tick. */
const HELD_BYTES = 67_108_864;
const USEC_PER_TICK = 10_000;

type ChildKind = WorldChildKind;

/** What a child of this kind holds beyond its fact, and what the world tells the suite of it. */
function holdsFor(
  kind: ChildKind,
  pid: number,
): { readonly holds: MemoryProcess; readonly child: Partial<WorldChild> } {
  if (kind === "with-open-files") {
    const writing = { device: FILE_DEVICE, inode: BigInt(pid) };
    const reading = { device: FILE_DEVICE, inode: BigInt(pid + 1) };
    return {
      holds: {
        openFiles: [
          { descriptor: WRITING_DESCRIPTOR, isWritable: true, path: "/world/writing", ...writing },
          { descriptor: READING_DESCRIPTOR, isWritable: false, path: "/world/reading", ...reading },
        ],
      },
      child: { files: { writing, reading } },
    };
  }
  if (kind === "holding") {
    return { holds: { use: { memoryBytes: HELD_BYTES, cpuUserUsec: 0, cpuSystemUsec: 0 } }, child: {} };
  }
  if (kind === "with-variable") {
    const variable = { name: VARIABLE, value: `value-${pid}` };
    return { holds: { environment: { [variable.name]: variable.value } }, child: { variable } };
  }
  return { holds: {}, child: {} };
}

/** A fresh fact for a child of this kind, started now. */
function factFor(kind: ChildKind, options: { readonly pid: number; readonly now: number }): ProcessFact {
  const start = parseProcessStart(String(options.now));
  if (start === undefined) {
    throw new Error("the world's clock gave no start");
  }
  const base: ProcessFact = {
    pid: options.pid,
    start,
    parent: INIT,
    group: options.pid,
    terminal: 0,
    foregroundGroup: 0,
    isSessionLeader: false,
    run: "sleeping",
    cpuTicks: 0,
    command: kind,
  };
  if (kind === "busy") {
    return { ...base, run: "running" };
  }
  if (kind === "on-terminal") {
    return { ...base, terminal: TERMINAL, foregroundGroup: options.pid, isSessionLeader: true };
  }
  return base;
}

/** A scripted world over the memory facts: time is a number, and a busy child's CPU time follows it. */
function memoryWorld(): ProcessWorld {
  const facts = createProcessFactsMemory();
  facts.put({ ...factFor("sleeping", { pid: INIT, now: 1 }), parent: 0 }, { unreadable: ["environment"] });
  const busy = new Set<number>();
  let now = 1;
  let nextPid = FIRST_PID;
  const current = (pid: number): ProcessFact => {
    const read = facts.fact(pid);
    if (read.kind !== "known") {
      throw new Error(`no process ${pid}`);
    }
    return read.value;
  };
  return {
    facts,
    child: (kind: ChildKind): Promise<WorldChild> => {
      nextPid += 1;
      const pid = nextPid;
      const fact = factFor(kind, { pid, now });
      const { holds, child } = holdsFor(kind, pid);
      facts.put(fact, holds);
      if (kind === "busy") {
        busy.add(pid);
      }
      return Promise.resolve({
        ...child,
        pid,
        parent: fact.parent,
        terminal: fact.terminal || undefined,
        signal: (name: "SIGSTOP" | "SIGCONT"): void => {
          let run: ProcessFact["run"] = "sleeping";
          if (name === "SIGSTOP") {
            run = "stopped";
          }
          facts.put({ ...current(pid), run });
        },
        end: (): Promise<void> => {
          busy.delete(pid);
          facts.remove(pid);
          return Promise.resolve();
        },
      });
    },
    pass: (ms: number): Promise<void> => {
      now += ms;
      for (const pid of busy) {
        const cpuTicks = current(pid).cpuTicks + Math.floor(ms / TICK_MS);
        const use = { memoryBytes: 0, cpuUserUsec: cpuTicks * USEC_PER_TICK, cpuSystemUsec: 0 };
        facts.put({ ...current(pid), cpuTicks }, { use });
      }
      // A turn of the event loop, as time passing takes: the suite's waits stay ones a test timeout can end.
      return Bun.sleep(0);
    },
    absentPid: (): number => NO_SUCH_PID,
  };
}

processFactsContract("the memory table", memoryWorld);

const PID = 1000;

test("a reused pid does not retain its old identity, terminal or unreadable environment", () => {
  const table = createSessionTable();
  table.put({ pid: PID, terminal: TERMINAL, isHidden: true });
  const { facts } = table;
  const first = facts.fact(PID);
  if (first.kind !== "known") {
    throw new Error("the first process is missing");
  }
  const file = { descriptor: 1, path: "/output", device: 1n, inode: 2n, isWritable: true };
  facts.put(first.value, {
    unreadable: ["environment"],
    openFiles: [file],
    use: { memoryBytes: 1, cpuUserUsec: 1, cpuSystemUsec: 1 },
  });
  expect(facts.openFiles(PID, 0).kind).toBe("unreadable");
  expect(facts.openFiles(PID, 1)).toEqual({ kind: "known", value: { files: [file], descriptors: 1 } });
  const before = facts.identity(PID);
  expect(facts.environment(PID, ["PATH"]).kind).toBe("unreadable");
  facts.remove(PID);
  expect(facts.identity(PID).kind).toBe("absent");
  table.put({ pid: PID });
  const after = facts.identity(PID);
  if (before.kind !== "known" || after.kind !== "known") {
    throw new Error("expected both lives of the pid to be readable");
  }
  expect(after.value.start).not.toBe(before.value.start);
  expect(after.value.terminal).toBe(0);
  expect(facts.openFiles(PID, 0)).toEqual({ kind: "known", value: { files: [], descriptors: 0 } });
  expect(facts.use(PID)).toEqual({
    kind: "known",
    value: { memoryBytes: 0, cpuUserUsec: 0, cpuSystemUsec: 0 },
  });
  expect(facts.onTerminal(TERMINAL)).toEqual({ kind: "known", value: [] });
  expect(facts.environment(PID, ["PATH"])).toEqual({
    kind: "known",
    value: new Map([["PATH", undefined]]),
  });
});
