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
/** How long a launch may take to place its process, as long as the pipe launcher waits for it (docs/architecture.md). */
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

/**
 * What a process proven to be no member may be answered: outside where the host keeps the grouping, and unknown too
 * where a process can leave it, for one that names no scope.
 */
function answersOutside(membership: ContainmentMembership): readonly Membership[] {
  if (membership.canLeave) {
    return ["outside", "unknown"];
  }
  return ["outside"];
}

function memberTests(makeWorld: () => ContainmentWorld): void {
  test("one mark names the complete family within budget, never one that took the leader's number or the id", () =>
    inWorld(makeWorld, async (world: ContainmentWorld) => {
      const made = await world.contain();
      const outsider = await world.outsider();
      const first = known(world.membership.members(made, roomy()));
      expect(first.pids).toEqual([made.leader, made.child].sort((left, right) => left - right));
      const limited = world.membership.members(made, { processes: 1 });
      expect(limited.kind === "unreadable" && limited.reason).toContain("more than its budget can read");
      expect(known(world.membership.members(made, roomy()))).toEqual(first);
      expect(world.membership.membership(made, made.leader)).toBe("inside");
      expect(world.membership.membership(made, made.child)).toBe("inside");
      expect(world.membership.membership(made, outsider)).toBe("outside");
      expect(["unknown", "outside"]).toContain(world.membership.membership(made, world.absentPid()));
      // A pid the leader had, reused outside: being where the leader's parent is does not make it the leader.
      const reused = { id: made.id, leader: outsider };
      expect(answersOutside(world.membership)).toContain(world.membership.membership(reused, outsider));
      const refused = world.membership.members(reused, roomy());
      expect(refused.kind === "unreadable" && refused.reason.length > 0).toBe(true);
      expect(known(world.membership.members(made, roomy()))).toEqual(first);
      await made.end();
      expect(world.membership.membership(made, made.leader)).toBe("outside");
      const again = await world.contain(made.id);
      expect(known(world.membership.members(again, roomy())).mark).not.toBe(first.mark);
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
    "places a process started through its own launch inside within 20 s, at the first look with no wrapper, and never outside while it runs and never inside after it ends",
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
        await launched.end();
        expect(look()).not.toBe("inside");
      }),
    LAUNCH_TEST_MS,
  );
}

/** What a process that gets away from its leader is not: once a parent has exited, its descent proves nothing. */
function strayTests(makeWorld: () => ContainmentWorld): void {
  test("a child that loses its parent or session stays inside unless both grouping and the mark are lost", async () => {
    for (const how of ["ownSession", "orphaned", "cleared"] as const) {
      await inWorld(makeWorld, async (world: ContainmentWorld) => {
        const made = await world.stray(how);
        let allowed: readonly Membership[] = ["inside"];
        if (how === "cleared" && world.membership.canLeave) {
          allowed = answersOutside(world.membership);
        }
        expect(allowed, how).toContain(world.membership.membership(made, made.stray));
      });
    }
  });

  test(
    "a process started inside one containment through a second one's launch is inside the second, outside the first",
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
    launchTests(makeWorld);
    strayTests(makeWorld);
  });
}
