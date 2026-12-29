import { readFileSync } from "node:fs";
import { afterAll, expect, test } from "@seatd/host/_linux-tests";
import { markOwnTable } from "@seatd/host/linux/_own-proc";
import { createCgroupMembership } from "@seatd/host/linux/cgroup-membership.adapter";
import { createLinuxProcessFacts } from "@seatd/host/linux/process-facts.adapter";
import type { SeatObservedProcess } from "#features/seats/seat-process-inspection.port.ts";
import { seatNamed } from "#kernel/_seat-names.ts";
import { createProcessObserver } from "./process-observation.adapter.ts";
import type {
  OwnedEnvironment,
  OwnedHarnessEvidence,
  ProcessObserver,
  ProcessOwner,
} from "./process-observation.types.ts";
import { createSeatReadingWork } from "./seat-reading.adapter.ts";

/*
 * What reading a scoped seat costs the host: its processes are read one by one, never thread by thread. A seat's
 * harness runs dozens of threads, and a thread's own `children` file is the only place that thread's children are
 * listed (proc(5)), so a walk by children reads one file per thread; the scope already lists every process in it, each
 * naming its parent. A /proc and a cgroup tree are written as files, and the read syscalls this process makes while the
 * observer reads them (`syscr`, proc(5)) are what is measured.
 */

const SLICE = "user.slice/user-1000.slice/user@1000.service/app.slice";
const SCOPE = "seatd-spawn-reads-1.scope";
const LEADER = 4100;
const FIRST_CHILD = 4200;
const SECOND_CHILD = 4300;
const GRANDCHILD = 4400;
const OUTSIDER = 4500;
/** Thread ids are the pid times this, plus the thread's place. */
const THREAD_ID_SCALE = 100;
const FEW_THREADS = 1;
const MANY_THREADS = 48;
/** A scope holding more processes than one scan reads, all children of its leader. */
const CROWD = 70;
const CROWD_FIRST = 5000;
/** Reads another thread of this process may make while one is measured: the runner's own, rounded up. */
const READ_SLACK = 4;
/** How many times each read is measured; the fewest reads it took is its cost, as other reads only add to it. */
const MEASUREMENTS = 5;
const START = 123_456;
const CONFIG_DIR = "/configured/claude";
const ENV_PREFIX = "$";
const IO_COUNT = /^syscr: (?<count>\d+)$/mu;

interface WrittenProcess {
  readonly pid: number;
  readonly parent: number;
  readonly threads: number;
  /** The group its cgroup record names, below the slice; the scope's own unless it strayed. */
  readonly group: string;
  /** It ended after its stat was read: its threads are gone, as they go first when a process is reaped. */
  readonly hasEnded?: boolean;
}

const folders: string[] = [];

afterAll(async () => {
  await Bun.spawn(["rm", "-rf", "--", ...folders]).exited;
});

function statLine(process: WrittenProcess): string {
  return `${process.pid} (harness) S ${process.parent} ${process.pid} ${process.pid} 0 -1 0 0 0 0 0 1 2 0 0 20 0 ${process.threads} 0 ${START} 0 0\n`;
}

async function writeProcess(
  procRoot: string,
  process: WrittenProcess,
  children: readonly number[],
): Promise<void> {
  const folder = `${procRoot}/${process.pid}`;
  await Bun.write(`${folder}/stat`, statLine(process));
  await Bun.write(`${folder}/cgroup`, `0::/${SLICE}/${process.group}\n`);
  await Bun.write(`${folder}/environ`, `CLAUDE_CONFIG_DIR=${CONFIG_DIR}\0HOME=/home/someone\0`);
  if (process.hasEnded === true) {
    return;
  }
  for (let place = 0; place < process.threads; place += 1) {
    const thread = `${folder}/task/${process.pid * THREAD_ID_SCALE + place}`;
    await Bun.write(`${thread}/stat`, statLine(process));
    // Each child was started by its own thread where there are enough, so no one thread's list names them all.
    const listed = children
      .filter((_child, index) => index % process.threads === place)
      .map((child) => `${child} `);
    await Bun.write(`${thread}/children`, listed.join(""));
  }
}

/** A /proc and a cgroup tree holding `processes`, and an observer over them; the scope lists all but strays. */
async function writtenSeat(processes: readonly WrittenProcess[]): Promise<ProcessObserver> {
  const folder = `/tmp/seatd-observation-reads-${crypto.randomUUID()}`;
  folders.push(folder);
  const procRoot = `${folder}/proc`;
  const cgroupRoot = `${folder}/cgroup`;
  for (const process of processes) {
    const children = processes.filter((other) => other.parent === process.pid).map((other) => other.pid);
    await writeProcess(procRoot, process, children);
  }
  // Its `self` names this process, as this process's own /proc does: the observer reads it as the host's table.
  markOwnTable(procRoot);
  const members = processes.filter((process) => process.group === SCOPE).map((process) => `${process.pid}\n`);
  await Bun.write(`${cgroupRoot}/${SLICE}/${SCOPE}/cgroup.procs`, members.join(""));
  return createProcessObserver({
    facts: createLinuxProcessFacts({ procRoot }),
    membership: createCgroupMembership({ procRoot, cgroupRoot }),
  });
}

/** A harness with two children in its scope, one of them with a child of its own, and one child that strayed. */
function harnessTree(threads: number): readonly WrittenProcess[] {
  return [
    { pid: LEADER, parent: 1, threads, group: SCOPE },
    { pid: FIRST_CHILD, parent: LEADER, threads, group: SCOPE },
    { pid: SECOND_CHILD, parent: LEADER, threads, group: SCOPE },
    { pid: GRANDCHILD, parent: FIRST_CHILD, threads, group: SCOPE },
    { pid: OUTSIDER, parent: LEADER, threads, group: "elsewhere.scope" },
  ];
}

const owner: ProcessOwner = { pid: LEADER, scope: SCOPE };

/** The read syscalls this process has made so far, read without yielding to anything else that reads. */
function readsSoFar(): number {
  const count = IO_COUNT.exec(readFileSync("/proc/self/io", "utf8"))?.groups?.count;
  if (count === undefined) {
    throw new Error("/proc/self/io names no read count");
  }
  return Number(count);
}

/** The answer `read` gives, and the fewest read syscalls it took in `MEASUREMENTS` runs. */
function measured<Answer>(read: () => Answer): { readonly answer: Answer; readonly reads: number } {
  let answer = read();
  let reads = Number.POSITIVE_INFINITY;
  for (let run = 0; run < MEASUREMENTS; run += 1) {
    const before = readsSoFar();
    answer = read();
    reads = Math.min(reads, readsSoFar() - before);
  }
  return { answer, reads };
}

/** The leader's harness environment, as the transcript lookup asks for it (transcript-layout.adapter.ts). */
function environmentOf(observer: ProcessObserver): OwnedEnvironment {
  return (
    observer.resolveOwnedEnvironment?.(owner, { requested: ["CLAUDE_CONFIG_DIR"] }) ?? { kind: "unavailable" }
  );
}

function configDirOf(answer: OwnedEnvironment): string | undefined {
  if (answer.kind !== "resolved") {
    return undefined;
  }
  return answer.values.get("CLAUDE_CONFIG_DIR");
}

function childrenByProcess(processes: readonly SeatObservedProcess[]): Record<number, readonly number[]> {
  return Object.fromEntries(processes.map((process) => [process.pid, process.children]));
}

test("observing a scoped seat reads as much for 48 threads a process as for one", async () => {
  const few = await writtenSeat(harnessTree(FEW_THREADS));
  const many = await writtenSeat(harnessTree(MANY_THREADS));
  const lean = measured(() => few.observe(owner, { isFresh: true }));
  const threaded = measured(() => many.observe(owner, { isFresh: true }));
  expect(threaded.answer.kind).toBe("known");
  expect(threaded.reads).toBeLessThan(lean.reads + READ_SLACK);
});

test("a scoped seat's processes name only their children in the scope", async () => {
  const observer = await writtenSeat(harnessTree(MANY_THREADS));
  const observation = observer.observe(owner, { isFresh: true });
  if (observation.kind !== "known") {
    throw new Error(observation.reason);
  }
  expect(observation.coverage).toBe("scope");
  expect(observation.processes.map((process) => process.pid)).toEqual([
    LEADER,
    FIRST_CHILD,
    SECOND_CHILD,
    GRANDCHILD,
  ]);
  expect(observation.processes.map((process) => process.tasks.length)).toEqual([
    MANY_THREADS,
    MANY_THREADS,
    MANY_THREADS,
    MANY_THREADS,
  ]);
  expect(childrenByProcess(observation.processes)).toEqual({
    [LEADER]: [FIRST_CHILD, SECOND_CHILD],
    [FIRST_CHILD]: [GRANDCHILD],
    [SECOND_CHILD]: [],
    [GRANDCHILD]: [],
  });
});

test("resolving a scoped harness's environment reads as much for 48 threads a process as for one", async () => {
  const few = await writtenSeat(harnessTree(FEW_THREADS));
  const many = await writtenSeat(harnessTree(MANY_THREADS));
  const lean = measured(() => environmentOf(few));
  const threaded = measured(() => environmentOf(many));
  expect(configDirOf(threaded.answer)).toBe(CONFIG_DIR);
  expect(threaded.reads).toBeLessThan(lean.reads + READ_SLACK);
});

test("resolving a harness's environment looks at its processes once, as confirming the answer does", async () => {
  const observer = await writtenSeat(harnessTree(FEW_THREADS));
  const resolving = measured(() => environmentOf(observer));
  const resolved = resolving.answer;
  if (resolved.kind !== "resolved") {
    throw new Error("the harness's environment was not resolved");
  }
  const confirming = measured(() => resolved.isCurrent());
  expect(confirming.answer).toBe(true);
  expect(resolving.reads).toBeLessThan(confirming.reads + READ_SLACK);
});

test("an idle seat with no record costs one ownership lookup for its program and transcript together", async () => {
  const observer = await writtenSeat([{ pid: LEADER, parent: 1, threads: FEW_THREADS, group: SCOPE }]);
  expect(configDirOf(environmentOf(observer))).toBe(CONFIG_DIR);
  const seat = seatNamed("idle-reader");
  const reader = createSeatReadingWork({
    homeDir: "/home/someone",
    observer,
    recordRunningSession: (): void => undefined,
  });
  reader.takeTable({
    seats: {
      [seat]: {
        declaration: { provider: "claude", workDir: "/work" },
        launchEnv: undefined,
        process: { ...owner, startedAtMs: START },
        binding: undefined,
      },
    },
    seatProcesses: [],
    layouts: {
      claude: {
        format: "processRecords",
        recordsDir: `${ENV_PREFIX}{CLAUDE_CONFIG_DIR:-~/.claude}/sessions`,
        projectsDir: `${ENV_PREFIX}{CLAUDE_CONFIG_DIR:-~/.claude}/projects`,
      },
    },
  });
  const alone = measured(() => reader.transcript(seat, { hasAssistant: true }));
  const together = measured(() =>
    reader.transcript(seat, { hasAssistant: true, record: { timestamp: "at", rules: [] } }),
  );
  expect(together.answer).toEqual(alone.answer);
  expect(together.reads).toBeLessThanOrEqual(alone.reads + READ_SLACK);
});

test("a harness child that ended while its scope was read is not named, so the other child is chosen", async () => {
  const [leader, first, second] = harnessTree(MANY_THREADS);
  if (leader === undefined || first === undefined || second === undefined) {
    throw new Error("the harness tree lost a process");
  }
  const observer = await writtenSeat([leader, first, { ...second, hasEnded: true }]);
  // The leader holds no evidence, so the harness is looked for among the children it names.
  const evidence: OwnedHarnessEvidence = {
    isCandidate: (): boolean => true,
    matches: (process: SeatObservedProcess): boolean => process.pid === FIRST_CHILD,
  };
  const answer = observer.resolveOwnedEnvironment?.(owner, {
    requested: ["CLAUDE_CONFIG_DIR"],
    evidence: (): OwnedHarnessEvidence => evidence,
  });
  expect(answer?.kind).toBe("resolved");
});

test("a harness whose scope holds more processes than a scan reads still resolves its environment", async () => {
  const crowd = Array.from({ length: CROWD }, (_unused, index) => ({
    pid: CROWD_FIRST + index,
    parent: LEADER,
    threads: FEW_THREADS,
    group: SCOPE,
  }));
  const observer = await writtenSeat([...harnessTree(MANY_THREADS), ...crowd]);
  expect(configDirOf(environmentOf(observer))).toBe(CONFIG_DIR);
});
