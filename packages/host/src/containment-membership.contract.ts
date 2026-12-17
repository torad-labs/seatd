import { describe, expect, test } from "bun:test";
import type { ContainmentMembership, Members, Membership } from "./containment-membership.port.ts";
import type { Read } from "./process-facts.port.ts";

/*
 * What every ContainmentMembership promises (.dev/plans/macos-support, milestone 03), stated once and run against each
 * implementation: the memory one everywhere, Linux's over cgroups on Linux. A world puts processes in a containment
 * and hands back its id and processes, without the suite knowing how it made them.
 */

/** A budget no containment of the suite's reaches. */
const ROOMY = 64;
/** How long a launch may take to place its process, as long as the pipe launcher waits for it (32-pipe-seats.md). */
const ARRIVAL_MS = 20_000;
/** How often a look for a launched process is made, as often as the pipe launcher looks. */
const LOOK_MS = 10;
/** A test that waits for a launch has the arrival's time and some to spare. */
const LAUNCH_TEST_MS = 30_000;

const roomy = (): { readonly processes: number } => ({ processes: ROOMY });

/** The members a read knew, failing the test when it knew none. */
function known(read: Read<Members>): Members {
  if (read.kind !== "known") {
    throw new Error(`expected known members, read ${JSON.stringify(read)}`);
  }
  return read.value;
}

/** Runs one test in a world of its own and ends what it made, however the test ends. */
async function inWorld(
  makeWorld: () => ContainmentWorld,
  body: (world: ContainmentWorld) => Promise<void>,
): Promise<void> {
  const world = makeWorld();
  try {
    await body(world);
  } finally {
    await world.end();
  }
}

function memberTests(makeWorld: () => ContainmentWorld): void {
  test("lists a leader and its child, sorted, with the same mark on a second read", () =>
    inWorld(makeWorld, async (world: ContainmentWorld) => {
      const made = await world.contain();
      const first = known(world.membership.members(made, roomy()));
      const second = known(world.membership.members(made, roomy()));
      expect(first.pids).toEqual([made.leader, made.child].sort((left, right) => left - right));
      expect(second.mark).toBe(first.mark);
    }));

  test("lists no process started outside it, and proves that one outside", () =>
    inWorld(makeWorld, async (world: ContainmentWorld) => {
      const made = await world.contain();
      const outsider = await world.outsider();
      expect(known(world.membership.members(made, roomy())).pids).not.toContain(outsider);
      expect(world.membership.membership(made, outsider)).toBe("outside");
    }));

  test("proves its leader and its child inside", () =>
    inWorld(makeWorld, async (world: ContainmentWorld) => {
      const made = await world.contain();
      expect(world.membership.membership(made, made.leader)).toBe("inside");
      expect(world.membership.membership(made, made.child)).toBe("inside");
    }));

  test("asked of a process outside it as if it were its leader, never places it inside or on its way in", () =>
    inWorld(makeWorld, async (world: ContainmentWorld) => {
      const made = await world.contain();
      const outsider = await world.outsider();
      // A pid the leader had, reused by another process: being where its parent is does not make it the leader. A host
      // that keeps the grouping proves it outside; where a process can leave, one that names no scope may be unknown.
      let answers: Membership[] = ["outside"];
      if (world.membership.canLeave) {
        answers = ["outside", "unknown"];
      }
      expect(answers).toContain(world.membership.membership({ id: made.id, leader: outsider }, outsider));
    }));

  test("asked with a leader that is not in it, is unreadable with a reason", () =>
    inWorld(makeWorld, async (world: ContainmentWorld) => {
      const made = await world.contain();
      const outsider = await world.outsider();
      const read = world.membership.members({ id: made.id, leader: outsider }, roomy());
      expect(read.kind).toBe("unreadable");
      expect(read.kind === "unreadable" && read.reason.length > 0).toBe(true);
    }));
}

function budgetTests(makeWorld: () => ContainmentWorld): void {
  test("with a budget below its members is unreadable, saying so, never a short list", () =>
    inWorld(makeWorld, async (world: ContainmentWorld) => {
      const made = await world.contain();
      const read = world.membership.members(made, { processes: 1 });
      expect(read.kind === "unreadable" && read.reason).toContain("more than its budget can read");
    }));
}

function lifeTests(makeWorld: () => ContainmentWorld): void {
  test("ended and made again under the same id, has another mark", () =>
    inWorld(makeWorld, async (world: ContainmentWorld) => {
      const first = await world.contain();
      const before = known(world.membership.members(first, roomy())).mark;
      await first.end();
      const again = await world.contain(first.id);
      expect(known(world.membership.members(again, roomy())).mark).not.toBe(before);
    }));

  test("proves its leader outside once the containment ended, so a leader that left is never read as a guess", () =>
    inWorld(makeWorld, async (world: ContainmentWorld) => {
      const made = await world.contain();
      await made.end();
      expect(world.membership.membership(made, made.leader)).toBe("outside");
    }));

  test("for a pid no process has, is unknown or outside and never throws", () =>
    inWorld(makeWorld, async (world: ContainmentWorld) => {
      const made = await world.contain();
      expect(["unknown", "outside"]).toContain(world.membership.membership(made, world.absentPid()));
    }));
}

/** Looks every `LOOK_MS` until the answer is `inside` or the clock passes `until`, and gives the last answer. */
async function lookUntilInside(look: () => Membership, until: number): Promise<Membership> {
  const answer = look();
  if (answer === "inside" || Date.now() >= until) {
    return answer;
  }
  await Bun.sleep(LOOK_MS);
  return await lookUntilInside(look, until);
}

/** What the pipe launcher asks, its first caller: whether the process it started is in its containment yet. */
function launchTests(makeWorld: () => ContainmentWorld): void {
  test(
    "places a process started through its own launch inside within 20 s, at the first look with no wrapper, and never outside while it runs, from its first look on",
    () =>
      inWorld(makeWorld, async (world: ContainmentWorld) => {
        const launched = await world.launch();
        const answers: Membership[] = [];
        const look = (): Membership => {
          const answer = world.membership.membership({ id: launched.id, leader: launched.pid }, launched.pid);
          answers.push(answer);
          return answer;
        };
        // With no wrapper there is nothing to wait for: the first look finds the process inside. A wrapper is looked
        // at at once too: until it has moved itself in, it is entering, never proof that it left.
        const firstLook = look();
        let unwrappedFirstLook: Membership = "inside";
        if (!launched.hasWrapper) {
          unwrappedFirstLook = firstLook;
        }
        expect(unwrappedFirstLook).toBe("inside");
        expect(await lookUntilInside(look, Date.now() + ARRIVAL_MS)).toBe("inside");
        expect(answers).not.toContain("outside");
      }),
    LAUNCH_TEST_MS,
  );

  test(
    "never places a process that has ended inside",
    () =>
      inWorld(makeWorld, async (world: ContainmentWorld) => {
        const launched = await world.launch();
        const look = (): Membership =>
          world.membership.membership({ id: launched.id, leader: launched.pid }, launched.pid);
        await lookUntilInside(look, Date.now() + ARRIVAL_MS);
        await launched.end();
        expect(look()).not.toBe("inside");
      }),
    LAUNCH_TEST_MS,
  );
}

/** What a process that gets away from its leader is not: once a parent has exited, its descent proves nothing. */
function strayTests(makeWorld: () => ContainmentWorld): void {
  test("8. a child of a member that starts its own session and keeps its environment is inside", () =>
    inWorld(makeWorld, async (world: ContainmentWorld) => {
      const made = await world.stray("ownSession");
      expect(world.membership.membership(made, made.stray)).toBe("inside");
    }));

  test("9. a child whose parent has exited is still inside", () =>
    inWorld(makeWorld, async (world: ContainmentWorld) => {
      const made = await world.stray("orphaned");
      expect(world.membership.membership(made, made.stray)).toBe("inside");
    }));

  test(
    "10. a process started inside one containment through a second one's launch is inside the second, outside the first",
    () =>
      inWorld(makeWorld, async (world: ContainmentWorld) => {
        const { outer, inner } = await world.nest();
        const look = (): Membership =>
          world.membership.membership({ id: inner.id, leader: inner.pid }, inner.pid);
        expect(await lookUntilInside(look, Date.now() + ARRIVAL_MS)).toBe("inside");
        expect(world.membership.membership(outer, inner.pid)).toBe("outside");
        expect(known(world.membership.members(outer, roomy())).pids).not.toContain(inner.pid);
      }),
    LAUNCH_TEST_MS,
  );

  test("11. a child in its own session with a cleared environment, which outlived its parent, is lost only where it can leave", () =>
    inWorld(makeWorld, async (world: ContainmentWorld) => {
      const made = await world.stray("cleared");
      // The loss a host that keeps no grouping states (milestone 10): never read as inside there, so nobody takes it
      // for a bug fixed, and always inside where the host holds the grouping.
      let allowed: readonly Membership[] = ["inside"];
      if (world.membership.canLeave) {
        allowed = ["outside", "unknown"];
      }
      expect(allowed).toContain(world.membership.membership(made, made.stray));
    }));
}

/** How a process a containment's leader started gets away from the leader. */
export type Stray = "ownSession" | "orphaned" | "cleared";

/** A containment whose leader started a process that got away from it as asked. */
export interface StrayContainment {
  readonly id: string;
  readonly leader: number;
  readonly stray: number;
}

/** A containment whose leader started a process through a second containment's launch, and that process. */
export interface NestedContainments {
  readonly outer: { readonly id: string; readonly leader: number };
  readonly inner: { readonly id: string; readonly pid: number };
}

/** One containment the world made: a leader and one child of it, both inside. */
export interface WorldContainment {
  readonly id: string;
  readonly leader: number;
  readonly child: number;
  /** Ends the containment and every process in it, and waits until it is gone. */
  end(): Promise<void>;
}

/**
 * One process the world started through the containment's own launch, as a seat's program is started, handed back
 * as soon as it is started and before anyone looked at it.
 */
export interface WorldLaunch {
  /** The containment the launch asked for. */
  readonly id: string;
  readonly pid: number;
  /**
   * Whether the launch runs a wrapper first, which places itself in the containment and only then becomes the
   * process, as `systemd-run --scope` does. With none, the process is in its containment from its first instruction.
   */
  readonly hasWrapper: boolean;
  /** Ends the process and waits until it has ended. */
  end(): Promise<void>;
}

export interface ContainmentWorld {
  readonly membership: ContainmentMembership;
  /** Starts one process in a fresh containment through the containment's own launch. */
  launch(): Promise<WorldLaunch>;
  /** Makes a containment with a leader and one child, under `id` when one is given, else under a fresh id. */
  contain(id?: string): Promise<WorldContainment>;
  /**
   * Makes a containment whose leader starts a process that gets away from it: in a session of its own with its
   * environment (`ownSession`), under a parent that then exits (`orphaned`), or both of those with an empty
   * environment (`cleared`). Answers once that process runs as asked.
   */
  stray(how: Stray): Promise<StrayContainment>;
  /** Makes a containment whose leader starts a process through a second, fresh containment's own launch. */
  nest(): Promise<NestedContainments>;
  /** A live process outside every containment the world made. */
  outsider(): Promise<number>;
  /** A pid no live process has. */
  absentPid(): number;
  /** Ends everything the world made. */
  end(): Promise<void>;
}

/** Registers the contract's tests for one implementation; each test makes a fresh world with `makeWorld`. */
export function containmentMembershipContract(name: string, makeWorld: () => ContainmentWorld): void {
  describe(`ContainmentMembership: ${name}`, () => {
    memberTests(makeWorld);
    budgetTests(makeWorld);
    lifeTests(makeWorld);
    launchTests(makeWorld);
    strayTests(makeWorld);
  });
}
