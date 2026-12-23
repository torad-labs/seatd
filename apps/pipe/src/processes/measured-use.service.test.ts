import { describe, expect, test } from "bun:test";
import type { ProcessEvent, ProcessEvents } from "@seatd/host/process-events.port";
import { createProcessFactsMemory } from "@seatd/host/process-facts.memory";
import type { ProcessFact, ProcessUse } from "@seatd/host/process-facts.port";
import { parseProcessStart } from "@seatd/host/process-start";
import { manualPipeTimer } from "../pipe/_manual-pipe-timer.ts";
import { createMemoryPipeJournal } from "../stream-v2/pipe-journal.memory.ts";
import { observeProcesses } from "./observe-processes.service.ts";

/*
 * What a program and the processes below it are recorded to have used, as each ends: told of by the host, and found by
 * looking. Every process here holds one byte and has used one microsecond for each millisecond it has run, so a figure
 * on a frame is the moment it was read.
 */

const PROGRAM = 10;
const HELPER = 11;
const SECOND_MS = 1000;
const STEP_MS = 250;
/** How old a CPU time may be: the time between two looks, and the step the process ends in. */
const CPU_AGE_MS = 1250;
/** How old memory may be, whatever the process's age: thirty looks, and the step it ends in. */
const MOST_MEMORY_AGE_MS = 30_250;
const LONGEST_RUN_MS = 130_000;
/** Two runs that end between the same two reads of memory, the sixth and the seventh. */
const LONG_RUN_MS = 40_000;
const LONGER_RUN_MS = 55_000;

function processOf(pid: number, parent: number): ProcessFact {
  const start = parseProcessStart(String(pid));
  if (start === undefined) {
    throw new Error("the test's start is refused");
  }
  return {
    pid,
    start,
    parent,
    group: PROGRAM,
    terminal: 0,
    foregroundGroup: 0,
    isSessionLeader: false,
    run: "sleeping",
    cpuTicks: 0,
    command: "sh",
  };
}

interface Scene {
  run(milliseconds: number): void;
  becomeAnother(): void;
  /** Ends the helper, and gives what its last frame says it used. */
  endHelper(): ProcessUse | undefined;
  endProgram(): Promise<ProcessUse | undefined>;
}

function scene(coverage: "events" | "sampled"): Scene {
  const timer = manualPipeTimer();
  const facts = createProcessFactsMemory();
  const journal = createMemoryPipeJournal({ source: "use" });
  const live = new Map([
    [PROGRAM, processOf(PROGRAM, 1)],
    [HELPER, processOf(HELPER, PROGRAM)],
  ]);
  const age = (): void => {
    const now = timer.now();
    for (const fact of live.values()) {
      facts.put(fact, { use: { memoryBytes: now, cpuUserUsec: now, cpuSystemUsec: now } });
    }
  };
  let hear: (event: ProcessEvent) => void = (): void => undefined;
  let processEvents: Promise<ProcessEvents> | undefined;
  if (coverage === "events") {
    processEvents = Promise.resolve({
      coverage: "complete",
      follow: (_root: number, told: (event: ProcessEvent) => void) => {
        hear = told;
        return { isWhole: true, stop: (): void => undefined };
      },
      close: (): void => undefined,
    });
  }
  age();
  const end = observeProcesses(
    { journal, timer, generation: 1, signals: new Map(), processes: facts, processEvents },
    PROGRAM,
  );
  const leave = (pid: number): void => {
    live.delete(pid);
    facts.remove(pid);
    hear({ kind: "exited", pid, code: 0, signal: null });
  };
  return {
    run: (milliseconds: number): void => {
      if (timer.now() === 0) {
        hear({ kind: "started", pid: HELPER, parent: PROGRAM, command: "sh", workDir: "/w" });
      }
      for (let passed = 0; passed < milliseconds; passed += STEP_MS) {
        timer.advance(STEP_MS);
        age();
      }
    },
    becomeAnother: (): void => hear({ kind: "replaced", pid: HELPER, command: "node", workDir: "/w" }),
    endHelper: (): ProcessUse | undefined => {
      leave(HELPER);
      timer.advance(STEP_MS);
      for (const frame of journal.after(0)) {
        if (frame.kind === "process" && frame.event === "exited" && frame.pid === HELPER) {
          return frame.use;
        }
      }
      throw new Error("no frame tells of the helper's end");
    },
    endProgram: (): Promise<ProcessUse | undefined> => {
      leave(PROGRAM);
      return end();
    },
  };
}

/** The scene once its observation has begun, which the host's events take a turn of the loop to. */
async function begun(coverage: "events" | "sampled"): Promise<Scene> {
  const made = scene(coverage);
  await Bun.sleep(0);
  return made;
}

/** How old each figure was when the process that ran for `ranMs` ended. */
function agesOf(
  use: ProcessUse | undefined,
  ranMs: number,
): { readonly cpuMs: number; readonly memoryMs: number } {
  if (use === undefined) {
    throw new Error("nothing was recorded of what it used");
  }
  return {
    cpuMs: ranMs - Math.min(use.cpuUserUsec, use.cpuSystemUsec),
    memoryMs: ranMs - use.memoryBytes,
  };
}

for (const coverage of ["events", "sampled"] as const) {
  describe(`what a process used, where it is seen by ${coverage}`, () => {
    test("its CPU time is of its last second, and its memory of the later half of its run or its last 30 s", async () => {
      for (let ranMs = SECOND_MS; ranMs <= LONGEST_RUN_MS; ranMs += SECOND_MS) {
        const { run, endHelper, endProgram } = await begun(coverage);
        run(ranMs);
        for (const ages of [agesOf(endHelper(), ranMs), agesOf(await endProgram(), ranMs)]) {
          expect(ages.cpuMs).toBeLessThanOrEqual(CPU_AGE_MS);
          expect(ages.memoryMs).toBeLessThanOrEqual(Math.min(ranMs / 2 + CPU_AGE_MS, MOST_MEMORY_AGE_MS));
        }
      }
    });

    test("memory is not read again within seconds once a process has run for long", async () => {
      const [earlier, later] = [await begun(coverage), await begun(coverage)];
      earlier.run(LONG_RUN_MS);
      later.run(LONGER_RUN_MS);
      const [first, second] = [earlier.endHelper(), later.endHelper()];
      expect(first?.memoryBytes).toBeGreaterThan(0);
      expect(second?.memoryBytes).toBe(first?.memoryBytes ?? 0);
    });
  });
}

test("one that became another program after a long run has the memory of what it became", async () => {
  const { run, becomeAnother, endHelper } = await begun("events");
  run(LONG_RUN_MS);
  becomeAnother();
  run(SECOND_MS);
  expect(endHelper()?.memoryBytes).toBeGreaterThanOrEqual(LONG_RUN_MS);
});
