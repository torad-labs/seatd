import { describe, expect, test } from "bun:test";
import {
  type ContainmentMembershipMemory,
  createContainmentMembershipMemory,
} from "@seatd/host/containment-membership.memory";
import type {
  ContainmentKey,
  ContainmentMembership,
  Membership,
} from "@seatd/host/containment-membership.port";
import { createProcessFactsMemory, type ProcessFactsMemory } from "@seatd/host/process-facts.memory";
import { parseProcessStart } from "@seatd/host/process-start";
import { createProcessObserver, type ProcessOwner } from "./process-observation.adapter.ts";
import type { ProcessLineage } from "./process-observation.types.ts";

/*
 * One member's walk up its parents to the seat's leader, over a scripted process table and scope: `descendant` and
 * `outside` are proofs, `unresolved` leaves the answer to the scope, and a membership the host cannot tell makes the
 * walk unknown, never outside (.dev/plans/macos-support, milestone 03).
 */

const SCOPE = "seatd-spawn-lineage-0001.scope";
const INIT = 1;
const LEADER = 100;
const CHILD = 101;
const GRANDCHILD = 102;
const STRANGER = 300;
const FIRST_START = 7000;

interface World {
  readonly facts: ProcessFactsMemory;
  readonly membership: ContainmentMembershipMemory;
  /** The member's lineage, as a caller that read it with `procStart` (its own by default) asks for it. */
  lineageOf(
    member: number,
    asked?: { readonly owner?: ProcessOwner; readonly procStart?: string },
  ): ProcessLineage;
}

function startOf(pid: number): string {
  return String(FIRST_START + pid);
}

/** A leader, its child and grandchild in the scope, and a stranger outside it under init. */
function world(
  edge: (membership: ContainmentMembershipMemory) => ContainmentMembership = (
    membership: ContainmentMembershipMemory,
  ): ContainmentMembership => membership,
): World {
  const facts = createProcessFactsMemory();
  const membership = createContainmentMembershipMemory();
  for (const [pid, parent] of [
    [INIT, 0],
    [LEADER, INIT],
    [CHILD, LEADER],
    [GRANDCHILD, CHILD],
    [STRANGER, INIT],
  ] as const) {
    const start = parseProcessStart(startOf(pid));
    if (start === undefined) {
      throw new Error(`no start for ${pid}`);
    }
    facts.put({
      pid,
      start,
      parent,
      group: pid,
      terminal: 0,
      foregroundGroup: 0,
      isSessionLeader: false,
      run: "sleeping",
      cpuTicks: 0,
      command: "p",
    });
  }
  membership.place(SCOPE, [LEADER, CHILD, GRANDCHILD]);
  const observer = createProcessObserver({ facts, membership: edge(membership) });
  return {
    facts,
    membership,
    lineageOf: (member: number, asked = {}): ProcessLineage => {
      if (observer.lineage === undefined) {
        throw new Error("the observer walks no lineage");
      }
      const owner = asked.owner ?? { pid: LEADER, scope: SCOPE };
      return observer.lineage(owner, { pid: member, procStart: asked.procStart ?? startOf(member) });
    },
  };
}

function proofTests(): void {
  test("a member whose parents reach the leader inside the scope descends from it, with the chain it climbed", () => {
    const lineage = world().lineageOf(GRANDCHILD);
    expect(lineage).toMatchObject({ kind: "descendant", leader: { pid: LEADER } });
    expect(lineage.kind === "descendant" && lineage.chain.map((step) => step.pid)).toEqual([
      GRANDCHILD,
      CHILD,
      LEADER,
    ]);
  });

  test("a member outside the scope, gone, or with another start is outside", () => {
    const { lineageOf, facts } = world();
    expect(lineageOf(STRANGER).kind).toBe("outside");
    facts.remove(GRANDCHILD);
    expect(lineageOf(GRANDCHILD).kind).toBe("outside");
    expect(lineageOf(CHILD, { procStart: startOf(STRANGER) }).kind).toBe("outside");
  });

  test("without a scope, a member whose parents end without the leader is outside its tree", () => {
    const unscoped = { owner: { pid: LEADER } };
    expect(world().lineageOf(STRANGER, unscoped).kind).toBe("outside");
    expect(world().lineageOf(GRANDCHILD, unscoped).kind).toBe("descendant");
  });
}

/** Makes `pid` refuse `read`, keeping its fact as it was put. */
function refuse(facts: ProcessFactsMemory, pid: number, read: "fact" | "identity"): void {
  const current = facts.fact(pid);
  if (current.kind !== "known") {
    throw new Error(`no process ${pid}`);
  }
  facts.put(current.value, { unreadable: [read] });
}

function readTests(): void {
  test("a parent whose fact the host refuses, as macOS refuses another user's, is climbed by its identity", () => {
    const { lineageOf, facts } = world();
    refuse(facts, INIT, "fact");
    expect(lineageOf(STRANGER, { owner: { pid: LEADER } }).kind).toBe("outside");
    expect(lineageOf(GRANDCHILD, { owner: { pid: LEADER } }).kind).toBe("descendant");
  });

  test("a step whose identity the host cannot read makes the walk unknown, never outside", () => {
    const { lineageOf, facts } = world();
    refuse(facts, INIT, "identity");
    expect(lineageOf(STRANGER, { owner: { pid: LEADER } }).kind).toBe("unknown");
  });
}

function scopeTests(): void {
  test("a member whose parents leave the seat scope is unresolved, left to the scope's own membership", () => {
    const { lineageOf, membership } = world();
    membership.place(SCOPE, [LEADER, GRANDCHILD]);
    expect(lineageOf(GRANDCHILD)).toMatchObject({
      kind: "unresolved",
      reason: "the member's parents leave the seat scope",
    });
  });

  test("a membership the host cannot tell makes the walk unknown, never outside", () => {
    const { lineageOf } = world(
      (membership: ContainmentMembershipMemory): ContainmentMembership => ({
        ...membership,
        membership: (containment: ContainmentKey, pid: number): Membership => {
          if (pid === GRANDCHILD) {
            return "unknown";
          }
          return membership.membership(containment, pid);
        },
      }),
    );
    expect(lineageOf(GRANDCHILD).kind).toBe("unknown");
  });

  test("where a process can leave its containment, membership is no proof and the walk follows parents alone", () => {
    const { lineageOf } = world(
      (membership: ContainmentMembershipMemory): ContainmentMembership => ({ ...membership, canLeave: true }),
    );
    expect(lineageOf(STRANGER).kind).not.toBe("descendant");
    const reached = world((membership: ContainmentMembershipMemory): ContainmentMembership => {
      membership.place(SCOPE, [LEADER]);
      return { ...membership, canLeave: true };
    }).lineageOf(GRANDCHILD);
    expect(reached.kind).toBe("descendant");
  });
}

describe("a member's lineage", () => {
  proofTests();
  readTests();
  scopeTests();
});
