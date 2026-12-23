import { describe, expect, test } from "bun:test";
import { inWorld, known, type Run } from "./_process-facts-run.ts";
import type { OpenFile, ProcessFact, ProcessIdentity } from "./process-facts.port.ts";
import { listTests } from "./process-facts-lists.contract.ts";
import type { ProcessWorld, WorldFile } from "./process-world.types.ts";

/*
 * What every ProcessFacts promises (.dev/plans/macos-support, milestone 02), stated once and run against each
 * implementation: the memory one everywhere, Linux's over /proc on Linux, macOS's on a Mac. A world gives the suite
 * real things to look at without the suite knowing how they were made.
 */

/** Long enough apart that two children's starts differ on a host that counts in 10 ms ticks. */
const APART_MS = 50;
/** Long enough for a busy child to use several 10 ms ticks. */
const BUSY_MS = 300;
/** Long enough for a signal to take effect. */
const SIGNAL_MS = 100;

/** What the holding child holds: 64 MiB. */
const HELD_BYTES = 67_108_864;

/** Under every budget the suite's children reach. */
const ROOMY = 64;
/** A variable no child of the suite has. */
const NOT_SET = "SEATD_WORLD_NOT_SET";

function lifeTests(makeWorld: () => ProcessWorld): void {
  test("a single thread and its process identity survive stop and resume but disappear on reap", () =>
    inWorld(makeWorld, async (run: Run) => {
      const child = await run.start("sleeping");
      const { facts } = run.world;
      const first = known(facts.fact(child.pid));
      expect(first.pid).toBe(child.pid);
      expect(first.parent).toBe(child.parent);
      expect(known(facts.children(child.parent))).toContain(child.pid);
      const threads = known(facts.threads(child.pid));
      expect(threads).toEqual([expect.any(String)]);
      child.signal("SIGSTOP");
      await run.world.pass(SIGNAL_MS);
      expect(known(facts.fact(child.pid)).run).toBe("stopped");
      child.signal("SIGCONT");
      await run.world.pass(SIGNAL_MS);
      expect(known(facts.fact(child.pid))).toMatchObject({ ...identityIn(first), run: "sleeping" });
      expect(known(facts.threads(child.pid))).toEqual(threads);
      await child.end();
      expect(facts.fact(child.pid).kind).toBe("absent");
      expect(facts.threads(child.pid).kind).toBe("absent");
      expect(known(facts.children(child.parent))).not.toContain(child.pid);
      expect(facts.fact(run.world.absentPid()).kind).toBe("absent");
    }));

  test("two children have distinct starts; only the survivor stays in the sorted user listing", () =>
    inWorld(makeWorld, async (run: Run) => {
      const first = await run.start("sleeping");
      await run.world.pass(APART_MS);
      const second = await run.start("sleeping");
      const firstStart = known(run.world.facts.fact(first.pid)).start;
      expect(known(run.world.facts.fact(second.pid)).start).not.toBe(firstStart);
      await run.world.pass(APART_MS);
      expect(known(run.world.facts.fact(first.pid)).start).toBe(firstStart);
      await second.end();
      const listed = known(run.world.facts.ofUser());
      expect(listed).toEqual(expect.arrayContaining([first.parent, first.pid]));
      expect(listed).not.toContain(second.pid);
      expect(listed).toEqual(listed.toSorted((left, right) => left - right));
    }));
}

/** The identity a fact carries, which the host's identity read of the same process must equal. */
function identityIn(fact: ProcessFact): ProcessIdentity {
  return { pid: fact.pid, start: fact.start, parent: fact.parent, terminal: fact.terminal };
}

function identityTests(makeWorld: () => ProcessWorld): void {
  test("pid 1 has parent 0 even when the host restricts its environment", () =>
    inWorld(makeWorld, (run: Run) => {
      const { facts } = run.world;
      expect(facts.identity(1)).toMatchObject({ kind: "known", value: { pid: 1, parent: 0 } });
      expect(["unreadable", "known"]).toContain(facts.environment(1, ["PATH"]).kind);
      return Promise.resolve();
    }));
}

function runTests(makeWorld: () => ProcessWorld): void {
  test("a sleeping child sleeps and uses no CPU; a busy one runs and its CPU time rises", () =>
    inWorld(makeWorld, async (run: Run) => {
      const sleeping = await run.start("sleeping");
      const busy = await run.start("busy");
      const { facts } = run.world;
      const sleptBefore = known(facts.fact(sleeping.pid));
      const busyBefore = known(facts.fact(busy.pid));
      const usedBefore = known(facts.use(busy.pid));
      await run.world.pass(BUSY_MS);
      const sleptAfter = known(facts.fact(sleeping.pid));
      const busyAfter = known(facts.fact(busy.pid));
      expect(sleptAfter.run).toBe("sleeping");
      expect(sleptAfter.cpuTicks).toBe(sleptBefore.cpuTicks);
      expect(busyAfter.run).toBe("running");
      expect(busyAfter.cpuTicks).toBeGreaterThan(busyBefore.cpuTicks);
      expect(known(facts.use(busy.pid)).cpuUserUsec).toBeGreaterThan(usedBefore.cpuUserUsec);
      await busy.end();
      expect(facts.use(busy.pid).kind).toBe("absent");
    }));
}

function fileTests(makeWorld: () => ProcessWorld): void {
  test("a file open for writing is listed writable with its device and inode, one open to read is not writable", () =>
    inWorld(makeWorld, async (run: Run) => {
      const child = await run.start("with-open-files");
      expect(run.world.facts.openFiles(child.pid, 1).kind).toBe("unreadable");
      const read = run.world.facts.openFiles(child.pid, ROOMY);
      if (read.kind !== "known" || child.files === undefined) {
        throw new Error(`expected known open files, read ${read.kind}`);
      }
      const { writing, reading } = child.files;
      const find = (file: WorldFile): OpenFile | undefined =>
        read.value.files.find((open) => open.device === file.device && open.inode === file.inode);
      expect(find(writing)?.isWritable).toBe(true);
      expect(find(reading)?.isWritable).toBe(false);
      expect(read.value.descriptors).toBeGreaterThanOrEqual(read.value.files.length);
    }));
}

function environmentTests(makeWorld: () => ProcessWorld): void {
  test("an environment answers a variable the child has, undefined for one it lacks, and no name not asked", () =>
    inWorld(makeWorld, async (run: Run) => {
      const child = await run.start("with-variable");
      if (child.variable === undefined) {
        throw new Error("the world gave its child no variable");
      }
      const read = run.world.facts.environment(child.pid, [child.variable.name, NOT_SET]);
      if (read.kind !== "known") {
        throw new Error(`expected a known environment, read ${read.kind}`);
      }
      expect([...read.value]).toEqual([
        [child.variable.name, child.variable.value],
        [NOT_SET, undefined],
      ]);
    }));
}

function terminalTests(makeWorld: () => ProcessWorld): void {
  test("the foreground leader has the same terminal in both views until it exits", () =>
    inWorld(makeWorld, async (run: Run) => {
      const child = await run.start("on-terminal");
      const fact = known(run.world.facts.fact(child.pid));
      expect(run.world.facts.identity(child.pid)).toEqual({ kind: "known", value: identityIn(fact) });
      expect(fact.terminal).not.toBe(0);
      expect(fact.terminal).toBe(child.terminal ?? -1);
      expect(fact.foregroundGroup).toBe(fact.group);
      expect(fact.group).toBe(child.pid);
      const elsewhere = await run.start("sleeping");
      expect(fact.isSessionLeader).toBe(true);
      expect(known(run.world.facts.fact(elsewhere.pid)).isSessionLeader).toBe(false);
      const listed = known(run.world.facts.onTerminal(child.terminal ?? -1));
      expect(listed).toContain(child.pid);
      expect(listed).not.toContain(elsewhere.pid);
      expect(run.world.facts.onTerminal(0)).toEqual({ kind: "known", value: [] });
      await child.end();
      expect(run.world.facts.identity(child.pid).kind).toBe("absent");
      expect(run.world.facts.identity(run.world.absentPid()).kind).toBe("absent");
    }));
}

function useTests(makeWorld: () => ProcessWorld): void {
  test("a child holding 64 MiB uses at least that much memory", () =>
    inWorld(makeWorld, async (run: Run) => {
      const child = await run.start("holding");
      const read = run.world.facts.use(child.pid);
      expect(read.kind === "known" && read.value.memoryBytes >= HELD_BYTES).toBe(true);
    }));
}

/** Registers the contract's tests for one implementation; each test makes a fresh world with `makeWorld`. */
export function processFactsContract(name: string, makeWorld: () => ProcessWorld): void {
  describe(`ProcessFacts: ${name}`, () => {
    lifeTests(makeWorld);
    identityTests(makeWorld);
    runTests(makeWorld);
    fileTests(makeWorld);
    environmentTests(makeWorld);
    terminalTests(makeWorld);
    listTests(makeWorld);
    useTests(makeWorld);
  });
}
