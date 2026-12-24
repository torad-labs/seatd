import { describe, expect, test } from "bun:test";
import { inWorld, known, type Run } from "./_process-facts-run.ts";
import type { OpenFile, ProcessFact, ProcessIdentity } from "./process-facts.port.ts";
import type { ProcessWorld, WorldFile } from "./process-world.types.ts";

/*
 * What every ProcessFacts promises (.dev/plans/macos-support, milestone 02), stated once and run against each
 * implementation: the memory one everywhere, Linux's over /proc on Linux, macOS's on a Mac. A world gives the suite
 * real things to look at without the suite knowing how they were made.
 */

/** Long enough apart that two children's starts differ on a host that counts in 10 ms ticks. */
const APART_MS = 50;
/** Long enough for a busy child to use several 10 ms ticks, and a sleeping one to show it uses none. */
const BUSY_MS = 300;
/** How long passes between two looks at a child that has yet to reach the state awaited. */
const LOOK_MS = 100;

/** What the holding child holds: 64 MiB. */
const HELD_BYTES = 67_108_864;

/** Under every budget the suite's children reach. */
const ROOMY = 64;
/** The host's first process, which another user runs (root, on Linux and macOS) and which leads its own group. */
const FIRST_PROCESS = 1;
/** A variable no child of the suite has. */
const NOT_SET = "SEATD_WORLD_NOT_SET";

/** Passes time until the child is as awaited: a loaded host takes its own time over a signal or a busy loop. */
async function until(run: Run, isReached: () => boolean): Promise<void> {
  while (!isReached()) {
    await run.world.pass(LOOK_MS);
  }
}

function lifeTests(makeWorld: () => ProcessWorld): void {
  test("only the reaped child disappears after stop and resume; its sibling retains a distinct identity", () =>
    inWorld(makeWorld, async (run: Run) => {
      const sibling = await run.start("sleeping");
      const siblingStart = known(run.world.facts.fact(sibling.pid)).start;
      await run.world.pass(APART_MS);
      const child = await run.start("sleeping");
      const { facts } = run.world;
      const first = known(facts.fact(child.pid));
      expect(first.pid).toBe(child.pid);
      expect(first.start).not.toBe(siblingStart);
      expect(first.parent).toBe(child.parent);
      expect(known(facts.children(child.parent))).toContain(child.pid);
      const listed = known(facts.ofUser());
      expect(listed).toEqual(expect.arrayContaining([child.parent, sibling.pid, child.pid]));
      expect(listed).toEqual(listed.toSorted((left, right) => left - right));
      const threads = known(facts.threads(child.pid));
      expect(threads).toEqual([expect.any(String)]);
      child.signal("SIGSTOP");
      await until(run, () => known(facts.fact(child.pid)).run === "stopped");
      child.signal("SIGCONT");
      await until(run, () => known(facts.fact(child.pid)).run === "sleeping");
      expect(known(facts.fact(child.pid))).toMatchObject({ ...identityIn(first), run: "sleeping" });
      expect(known(facts.threads(child.pid))).toEqual(threads);
      await child.end();
      expect(facts.fact(child.pid).kind).toBe("absent");
      expect(facts.threads(child.pid).kind).toBe("absent");
      expect(known(facts.children(child.parent))).not.toContain(child.pid);
      expect(facts.fact(run.world.absentPid()).kind).toBe("absent");
      expect(known(facts.fact(sibling.pid)).start).toBe(siblingStart);
      const remaining = known(facts.ofUser());
      expect(remaining).toEqual(expect.arrayContaining([sibling.parent, sibling.pid]));
      expect(remaining).not.toContain(child.pid);
      expect(remaining).toEqual(remaining.toSorted((left, right) => left - right));
    }));
}

/** The identity a fact carries, which the host's identity read of the same process must equal. */
function identityIn(fact: ProcessFact): ProcessIdentity {
  return { pid: fact.pid, start: fact.start, parent: fact.parent, terminal: fact.terminal };
}

function identityTests(makeWorld: () => ProcessWorld): void {
  test("pid 1 has a known identity with parent 0 even when its environment is unreadable", () =>
    inWorld(makeWorld, (run: Run) => {
      expect(["unreadable", "known"]).toContain(run.world.facts.environment(1, ["PATH"]).kind);
      expect(run.world.facts.identity(1)).toMatchObject({ kind: "known", value: { pid: 1, parent: 0 } });
      return Promise.resolve();
    }));
}

function runTests(makeWorld: () => ProcessWorld): void {
  test("a busy child's CPU time rises, a sleeping one's does not, and one holding 64 MiB uses that much", () =>
    inWorld(makeWorld, async (run: Run) => {
      const sleeping = await run.start("sleeping");
      const busy = await run.start("busy");
      const holding = await run.start("holding");
      const { facts } = run.world;
      expect(known(facts.use(holding.pid)).memoryBytes).toBeGreaterThanOrEqual(HELD_BYTES);
      await until(run, () => known(facts.fact(sleeping.pid)).run === "sleeping");
      const sleptBefore = known(facts.fact(sleeping.pid));
      const busyBefore = known(facts.fact(busy.pid));
      const usedBefore = known(facts.use(busy.pid));
      await run.world.pass(BUSY_MS);
      await until(
        run,
        () =>
          known(facts.fact(busy.pid)).cpuTicks > busyBefore.cpuTicks &&
          known(facts.use(busy.pid)).cpuUserUsec > usedBefore.cpuUserUsec,
      );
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
  test("the descriptor budget refuses partial results; a full read distinguishes writable and read-only inodes", () =>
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
  test("a terminal's leader has one identity, and its terminal and group list it alone until it is reaped", () =>
    inWorld(makeWorld, async (run: Run) => {
      const child = await run.start("on-terminal");
      const fact = known(run.world.facts.fact(child.pid));
      expect(fact.terminal).not.toBe(0);
      expect(fact.terminal).toBe(child.terminal ?? -1);
      expect(fact.foregroundGroup).toBe(fact.group);
      expect(fact.group).toBe(child.pid);
      expect(run.world.facts.identity(child.pid)).toEqual({ kind: "known", value: identityIn(fact) });
      const elsewhere = await run.start("sleeping");
      expect(fact.isSessionLeader).toBe(true);
      expect(known(run.world.facts.fact(elsewhere.pid)).isSessionLeader).toBe(false);
      const listed = known(run.world.facts.onTerminal(child.terminal ?? -1));
      expect(listed).toContain(child.pid);
      expect(listed).not.toContain(elsewhere.pid);
      expect(run.world.facts.onTerminal(0)).toEqual({ kind: "known", value: [] });
      expect(run.world.facts.inGroup(fact.group)).toEqual({ kind: "known", value: [child.pid] });
      // A group is read whoever runs it.
      expect(known(run.world.facts.inGroup(FIRST_PROCESS))).toContain(FIRST_PROCESS);
      await child.end();
      expect(run.world.facts.inGroup(fact.group)).toEqual({ kind: "known", value: [] });
      expect(run.world.facts.identity(child.pid).kind).toBe("absent");
      expect(run.world.facts.identity(run.world.absentPid()).kind).toBe("absent");
    }));

  test("a busy child's CPU time read alone lies between the uses read before and after it, and a reaped child has none", () =>
    inWorld(makeWorld, async (run: Run) => {
      const busy = await run.start("busy");
      const { facts } = run.world;
      await until(run, () => known(facts.cpu(busy.pid)).cpuUserUsec > 0);
      const [before, alone, after] = [facts.use(busy.pid), facts.cpu(busy.pid), facts.use(busy.pid)];
      if (before.kind !== "known" || alone.kind !== "known" || after.kind !== "known") {
        throw new Error(`expected known reads, read ${before.kind}, ${alone.kind} and ${after.kind}`);
      }
      expect(alone.value.cpuUserUsec).toBeGreaterThan(0);
      expect(alone.value.cpuUserUsec).toBeGreaterThanOrEqual(before.value.cpuUserUsec);
      expect(alone.value.cpuUserUsec).toBeLessThanOrEqual(after.value.cpuUserUsec);
      expect(alone.value.cpuSystemUsec).toBeGreaterThanOrEqual(before.value.cpuSystemUsec);
      expect(alone.value.cpuSystemUsec).toBeLessThanOrEqual(after.value.cpuSystemUsec);
      await busy.end();
      expect(facts.cpu(busy.pid).kind).toBe("absent");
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
  });
}
