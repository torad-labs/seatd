import { describe, expect, test } from "bun:test";
import type { OpenFile, ProcessFact, ProcessIdentity, Read } from "./process-facts.port.ts";
import type {
  WorldChildKind as ChildKind,
  ProcessWorld,
  WorldChild,
  WorldFile,
} from "./process-world.types.ts";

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

/** One test's world, and how it starts the children it ends when the test does. */
interface Run {
  readonly world: ProcessWorld;
  start(kind: ChildKind): Promise<WorldChild>;
}

/** The fact a read knew, failing the test when it knew none. */
function known(read: Read<ProcessFact>): ProcessFact {
  if (read.kind !== "known") {
    throw new Error(`expected a known fact, read ${JSON.stringify(read)}`);
  }
  return read.value;
}

/**
 * Runs one test in a world of its own and ends every child it started, however the test ends. Integration tests run
 * concurrently (bunfig.toml), so nothing is shared between two tests.
 */
async function inWorld(makeWorld: () => ProcessWorld, body: (run: Run) => Promise<void>): Promise<void> {
  const world = makeWorld();
  const children: WorldChild[] = [];
  try {
    await body({
      world,
      start: async (kind: ChildKind): Promise<WorldChild> => {
        const child = await world.child(kind);
        children.push(child);
        return child;
      },
    });
  } finally {
    await Promise.all(children.map((child) => child.end()));
  }
}

function lifeTests(makeWorld: () => ProcessWorld): void {
  test("a live child is known, with the same pid, parent and start on a second read", () =>
    inWorld(makeWorld, async (run: Run) => {
      const child = await run.start("sleeping");
      const first = known(run.world.facts.fact(child.pid));
      const second = known(run.world.facts.fact(child.pid));
      expect(first.pid).toBe(child.pid);
      expect(first.parent).toBe(child.parent);
      expect(second.start).toBe(first.start);
      expect(second.parent).toBe(first.parent);
    }));

  test("a child that exited and was reaped is absent, and so is a pid no process has", () =>
    inWorld(makeWorld, async (run: Run) => {
      const child = await run.start("sleeping");
      await child.end();
      expect(run.world.facts.fact(child.pid).kind).toBe("absent");
      expect(run.world.facts.fact(run.world.absentPid()).kind).toBe("absent");
    }));

  test("two children started apart have different starts, and a start holds while its process lives", () =>
    inWorld(makeWorld, async (run: Run) => {
      const first = await run.start("sleeping");
      await run.world.pass(APART_MS);
      const second = await run.start("sleeping");
      const firstStart = known(run.world.facts.fact(first.pid)).start;
      expect(known(run.world.facts.fact(second.pid)).start).not.toBe(firstStart);
      await run.world.pass(APART_MS);
      expect(known(run.world.facts.fact(first.pid)).start).toBe(firstStart);
    }));
}

/** The identity a fact carries, which the host's identity read of the same process must equal. */
function identityIn(fact: ProcessFact): ProcessIdentity {
  return { pid: fact.pid, start: fact.start, parent: fact.parent, terminal: fact.terminal };
}

function identityTests(makeWorld: () => ProcessWorld): void {
  test("a live child's identity is its fact's, terminal included, and a reaped child's is absent", () =>
    inWorld(makeWorld, async (run: Run) => {
      const child = await run.start("on-terminal");
      const fact = known(run.world.facts.fact(child.pid));
      expect(run.world.facts.identity(child.pid)).toEqual({ kind: "known", value: identityIn(fact) });
      await child.end();
      expect(run.world.facts.identity(child.pid).kind).toBe("absent");
      expect(run.world.facts.identity(run.world.absentPid()).kind).toBe("absent");
    }));

  test("pid 1, which another user runs on a real host, has a known identity with parent 0", () =>
    inWorld(makeWorld, (run: Run) => {
      expect(run.world.facts.identity(1)).toMatchObject({ kind: "known", value: { pid: 1, parent: 0 } });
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
      await run.world.pass(BUSY_MS);
      const sleptAfter = known(facts.fact(sleeping.pid));
      const busyAfter = known(facts.fact(busy.pid));
      expect(sleptAfter.run).toBe("sleeping");
      expect(sleptAfter.cpuTicks).toBe(sleptBefore.cpuTicks);
      expect(busyAfter.run).toBe("running");
      expect(busyAfter.cpuTicks).toBeGreaterThan(busyBefore.cpuTicks);
    }));

  test("a single-threaded child has one thread, the same one on a second read, and a reaped one has none", () =>
    inWorld(makeWorld, async (run: Run) => {
      const child = await run.start("sleeping");
      const first = run.world.facts.threads(child.pid);
      // An array in toMatchObject matches its length too: one thread.
      expect(first).toMatchObject({ kind: "known", value: [expect.any(String)] });
      expect(run.world.facts.threads(child.pid)).toEqual(first);
      await child.end();
      expect(run.world.facts.threads(child.pid).kind).toBe("absent");
    }));

  test("a child sent SIGSTOP is stopped, and sleeps again after SIGCONT", () =>
    inWorld(makeWorld, async (run: Run) => {
      const child = await run.start("sleeping");
      child.signal("SIGSTOP");
      await run.world.pass(SIGNAL_MS);
      expect(known(run.world.facts.fact(child.pid)).run).toBe("stopped");
      child.signal("SIGCONT");
      await run.world.pass(SIGNAL_MS);
      expect(known(run.world.facts.fact(child.pid)).run).toBe("sleeping");
    }));
}

function familyTests(makeWorld: () => ProcessWorld): void {
  test("a parent's children list its child, and stop listing it once the child is reaped", () =>
    inWorld(makeWorld, async (run: Run) => {
      const child = await run.start("sleeping");
      expect(run.world.facts.children(child.parent)).toMatchObject({
        kind: "known",
        value: expect.arrayContaining([child.pid]),
      });
      await child.end();
      const after = run.world.facts.children(child.parent);
      expect(after.kind).toBe("known");
      expect(after.kind === "known" && after.value.includes(child.pid)).toBe(false);
    }));
}

function fileTests(makeWorld: () => ProcessWorld): void {
  test("a file open for writing is listed writable with its device and inode, one open to read is not writable", () =>
    inWorld(makeWorld, async (run: Run) => {
      const child = await run.start("with-open-files");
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

  test("more descriptors than the limit is unreadable, never a partial list", () =>
    inWorld(makeWorld, async (run: Run) => {
      const child = await run.start("with-open-files");
      expect(run.world.facts.openFiles(child.pid, 1).kind).toBe("unreadable");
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

  test("pid 1's environment is unreadable or known, and reading it never throws", () =>
    inWorld(makeWorld, (run: Run) => {
      expect(["unreadable", "known"]).toContain(run.world.facts.environment(1, ["PATH"]).kind);
      return Promise.resolve();
    }));
}

function terminalTests(makeWorld: () => ProcessWorld): void {
  test("a child on a terminal names that terminal, and leads its foreground group", () =>
    inWorld(makeWorld, async (run: Run) => {
      const child = await run.start("on-terminal");
      const fact = known(run.world.facts.fact(child.pid));
      expect(fact.terminal).not.toBe(0);
      expect(fact.terminal).toBe(child.terminal ?? -1);
      expect(fact.foregroundGroup).toBe(fact.group);
      expect(fact.group).toBe(child.pid);
    }));

  test("every process on a terminal lists the child on it, and no terminal lists none", () =>
    inWorld(makeWorld, async (run: Run) => {
      const child = await run.start("on-terminal");
      const elsewhere = await run.start("sleeping");
      const listed = run.world.facts.onTerminal(child.terminal ?? -1);
      if (listed.kind !== "known") {
        throw new Error(`expected the terminal's processes, read ${JSON.stringify(listed)}`);
      }
      expect([listed.value.includes(child.pid), listed.value.includes(elsewhere.pid)]).toEqual([true, false]);
      expect(run.world.facts.onTerminal(0)).toEqual({ kind: "known", value: [] });
    }));
}

function listTests(makeWorld: () => ProcessWorld): void {
  test("every process of the user lists the test's own process and its child, sorted, and not a reaped one", () =>
    inWorld(makeWorld, async (run: Run) => {
      const child = await run.start("sleeping");
      const ended = await run.start("sleeping");
      await ended.end();
      const read = run.world.facts.ofUser();
      if (read.kind !== "known") {
        throw new Error(`expected the user's processes, read ${JSON.stringify(read)}`);
      }
      expect(read.value).toEqual(expect.arrayContaining([child.parent, child.pid]));
      expect(read.value).not.toContain(ended.pid);
      expect(read.value).toEqual(read.value.toSorted((left, right) => left - right));
    }));
}

function useTests(makeWorld: () => ProcessWorld): void {
  test("a child holding 64 MiB uses at least that much memory", () =>
    inWorld(makeWorld, async (run: Run) => {
      const child = await run.start("holding");
      const read = run.world.facts.use(child.pid);
      expect(read.kind === "known" && read.value.memoryBytes >= HELD_BYTES).toBe(true);
    }));

  test("a busy child's user CPU time rises, and a reaped child's use is absent", () =>
    inWorld(makeWorld, async (run: Run) => {
      const busy = await run.start("busy");
      const before = run.world.facts.use(busy.pid);
      await run.world.pass(BUSY_MS);
      const after = run.world.facts.use(busy.pid);
      if (before.kind !== "known" || after.kind !== "known") {
        throw new Error(`expected a known use, read ${before.kind} and ${after.kind}`);
      }
      expect(after.value.cpuUserUsec).toBeGreaterThan(before.value.cpuUserUsec);
      await busy.end();
      expect(run.world.facts.use(busy.pid).kind).toBe("absent");
    }));
}

/** Registers the contract's tests for one implementation; each test makes a fresh world with `makeWorld`. */
export function processFactsContract(name: string, makeWorld: () => ProcessWorld): void {
  describe(`ProcessFacts: ${name}`, () => {
    lifeTests(makeWorld);
    identityTests(makeWorld);
    runTests(makeWorld);
    familyTests(makeWorld);
    fileTests(makeWorld);
    environmentTests(makeWorld);
    terminalTests(makeWorld);
    listTests(makeWorld);
    useTests(makeWorld);
  });
}
