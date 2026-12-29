import { describe, expect, test } from "bun:test";
import { createSessionTable, type SessionTable } from "./_session-table.ts";
import type { Read } from "./process-facts.port.ts";
import { createSessionMembership, sweep } from "./session-membership.ts";

const TERMINAL = 34_816;
const OTHER_TERMINAL = 34_817;
const SCOPE = "seatd-spawn-table-1.scope";
const OTHER_SCOPE = "seatd-spawn-table-2.scope";
const ROOMY: { readonly processes: number } = { processes: 64 };
/** The pids the evidence cases script, each named for its part. */
const STARTER = 9;
const LEADER = 10;
const OTHERS_MEMBER = 11;
const ON_TERMINAL = 12;
const ALSO_ON_TERMINAL = 13;
const BELOW = 14;
const BELOW_BELOW = 15;
const ELSEWHERE = 16;
const TREE_CHILD = 20;
const TERMINAL_MATE = 21;
const NESTED_LEADER = 22;
const NESTED_CHILD = 23;
/** What was started on the terminal in place of a starter that died, as a daemon run again in its shell. */
const STARTERS_SUCCESSOR = 24;
/** A program the seat runs as root, and what that started. */
const ROOTS_CHILD = 25;
const BELOW_ROOTS = 26;
const NOT_PLACED = 31;
const CARRIER = 40;
const CARRIER_CHILD = 41;
const OTHER_CARRIER = 42;

/** A table holding one seat's leader on its own terminal, started by a process on none. */
function seatTable(): SessionTable {
  const table = createSessionTable();
  table.put({ pid: STARTER });
  table.put({ pid: LEADER, parent: STARTER, terminal: TERMINAL, isSessionLeader: true, scope: SCOPE });
  return table;
}

const KEY: { readonly id: string; readonly leader: number } = { id: SCOPE, leader: LEADER };

describe("session containment's evidence, in order", () => {
  test("the variable wins: another scope's id is outside on the seat's terminal and under its leader", () => {
    const table = seatTable();
    table.put({ pid: OTHERS_MEMBER, parent: LEADER, terminal: TERMINAL, scope: OTHER_SCOPE });
    const membership = createSessionMembership({ facts: table.facts });
    expect(membership.membership(KEY, OTHERS_MEMBER)).toBe("outside");
    table.put({ pid: CARRIER, scope: SCOPE, terminal: OTHER_TERMINAL });
    expect(membership.membership(KEY, CARRIER)).toBe("inside");
    table.facts.remove(CARRIER);
    expect(membership.membership(KEY, CARRIER)).toBe("outside");
  });

  test("a hidden orphan is inside by the terminal only while it belongs to the seat alone", () => {
    const table = seatTable();
    table.put({ pid: ON_TERMINAL, terminal: TERMINAL, isHidden: true });
    table.put({ pid: ALSO_ON_TERMINAL, terminal: TERMINAL });
    const membership = createSessionMembership({ facts: table.facts });
    expect(membership.membership(KEY, ON_TERMINAL)).toBe("inside");
    // An inherited terminal is no longer evidence once the child is not its session leader.
    table.put({ pid: STARTER, terminal: TERMINAL });
    table.put({ pid: LEADER, parent: STARTER, terminal: TERMINAL, isSessionLeader: false, scope: SCOPE });
    const answers = [membership.membership(KEY, ON_TERMINAL), membership.membership(KEY, ALSO_ON_TERMINAL)];
    expect(answers).toEqual(["unknown", "outside"]);
  });

  test("a terminal shared with a starter that died is still not the seat's, for a member, a scan or a stop", () => {
    const table = createSessionTable();
    table.put({ pid: LEADER, terminal: TERMINAL, scope: SCOPE });
    table.put({ pid: TREE_CHILD, parent: LEADER, terminal: TERMINAL, isHidden: true });
    table.put({ pid: STARTERS_SUCCESSOR, terminal: TERMINAL });
    table.put({ pid: ON_TERMINAL, terminal: TERMINAL, isHidden: true });
    const membership = createSessionMembership({ facts: table.facts });
    const placed = [membership.membership(KEY, STARTERS_SUCCESSOR), membership.membership(KEY, ON_TERMINAL)];
    expect(placed).toEqual(["outside", "unknown"]);
    const read = membership.members(KEY, ROOMY);
    expect(read.kind === "known" && read.value.pids).toEqual([LEADER, TREE_CHILD]);
    const swept = sweep({ facts: table.facts }, { id: SCOPE, leader: LEADER, budget: ROOMY });
    expect(swept).toEqual({ kind: "known", value: [LEADER, TREE_CHILD] });
  });

  test("a hidden environment below the leader is inside by descent, and unknown once its parents end elsewhere", () => {
    const table = seatTable();
    table.put({ pid: BELOW, parent: LEADER, isHidden: true });
    table.put({ pid: BELOW_BELOW, parent: BELOW, terminal: OTHER_TERMINAL, isHidden: true });
    table.put({ pid: ELSEWHERE, terminal: OTHER_TERMINAL, isHidden: true });
    const membership = createSessionMembership({ facts: table.facts });
    const answers = [membership.membership(KEY, BELOW_BELOW), membership.membership(KEY, ELSEWHERE)];
    expect(answers).toEqual(["inside", "unknown"]);
  });
});

describe("session containment's leader", () => {
  test("has as members itself, its terminal and its tree, less a nested scope and what that started", () => {
    const table = seatTable();
    table.put({ pid: TREE_CHILD, parent: LEADER, isHidden: true });
    table.put({ pid: TERMINAL_MATE, terminal: TERMINAL, isHidden: true });
    table.put({ pid: NESTED_LEADER, parent: LEADER, scope: OTHER_SCOPE });
    table.put({ pid: NESTED_CHILD, parent: NESTED_LEADER, isHidden: true });
    const membership = createSessionMembership({ facts: table.facts });
    expect(membership.members(KEY, { ...ROOMY, processes: 1 }).kind).toBe("unreadable");
    const read = membership.members(KEY, ROOMY);
    expect(read.kind === "known" && read.value.pids).toEqual([LEADER, TREE_CHILD, TERMINAL_MATE]);
  });

  test("hidden, still has its members read, since the daemon placed it; one placed nowhere has none", () => {
    const table = createSessionTable();
    table.put({ pid: LEADER, isHidden: true });
    table.put({ pid: TREE_CHILD, parent: LEADER, isHidden: true });
    table.put({ pid: NOT_PLACED });
    const membership = createSessionMembership({ facts: table.facts });
    expect(membership.membership(KEY, LEADER)).toBe("unknown");
    const read = membership.members(KEY, ROOMY);
    expect(read.kind === "known" && read.value.pids).toEqual([LEADER, TREE_CHILD]);
    expect(membership.members({ id: SCOPE, leader: NOT_PLACED }, ROOMY).kind).toBe("unreadable");
    table.facts.remove(LEADER);
    expect(membership.membership(KEY, LEADER)).toBe("outside");
    table.put({ pid: LEADER, scope: OTHER_SCOPE });
    expect(membership.membership(KEY, LEADER)).toBe("outside");
  });
});

describe("a sweep of the user's processes", () => {
  test("finds what carries the id in a session of its own, and what each one it found started", () => {
    const table = seatTable();
    table.put({ pid: CARRIER, scope: SCOPE });
    table.put({ pid: CARRIER_CHILD, parent: CARRIER, isHidden: true });
    table.put({ pid: OTHER_CARRIER, scope: OTHER_SCOPE });
    const swept = sweep({ facts: table.facts }, { id: SCOPE, budget: ROOMY });
    expect(swept).toEqual({ kind: "known", value: [LEADER, CARRIER, CARRIER_CHILD] });
  });

  test("naming a hidden leader recovers its tree only until the pid is reused", () => {
    const table = createSessionTable();
    table.put({ pid: LEADER, terminal: TERMINAL, isHidden: true });
    table.put({ pid: TREE_CHILD, parent: LEADER, isHidden: true });
    const unnamed = sweep({ facts: table.facts }, { id: SCOPE, budget: ROOMY });
    const named = sweep({ facts: table.facts }, { id: SCOPE, leader: LEADER, budget: ROOMY });
    expect([unnamed, named]).toEqual([
      { kind: "known", value: [] },
      { kind: "known", value: [LEADER, TREE_CHILD] },
    ]);
    table.put({ pid: LEADER });
    table.put({ pid: TREE_CHILD, parent: LEADER });
    const swept = sweep({ facts: table.facts }, { id: SCOPE, leader: LEADER, budget: ROOMY });
    expect(swept).toEqual({ kind: "known", value: [] });
  });

  test("keeps the leader and what it can reach round a process that hides its children, and nothing of another's", () => {
    const table = seatTable();
    table.put({ pid: ROOTS_CHILD, parent: LEADER, isForeign: true });
    table.put({ pid: BELOW_ROOTS, parent: ROOTS_CHILD, isHidden: true });
    table.put({ pid: TREE_CHILD, parent: LEADER, isHidden: true });
    table.put({ pid: BELOW, parent: TREE_CHILD, isHidden: true });
    table.put({ pid: ELSEWHERE, isHidden: true });
    const found = { kind: "known", value: [LEADER, BELOW, TREE_CHILD, ROOTS_CHILD] } as const;
    expect(sweep({ facts: table.facts }, { id: SCOPE, leader: LEADER, budget: ROOMY })).toEqual(found);
    expect(sweep({ facts: table.facts }, { id: SCOPE, budget: ROOMY })).toEqual(found);
    expect(createSessionMembership({ facts: table.facts }).members(KEY, ROOMY).kind).toBe("unreadable");
  });

  test("takes as much of a tree past its budget as the budget allows", () => {
    const table = seatTable();
    table.put({ pid: BELOW, parent: LEADER, isHidden: true });
    table.put({ pid: BELOW_BELOW, parent: BELOW, isHidden: true });
    const swept = sweep({ facts: table.facts }, { id: SCOPE, leader: LEADER, budget: { processes: 2 } });
    expect(swept).toEqual({ kind: "known", value: [LEADER, BELOW] });
  });

  test("is unreadable when the user's processes cannot be listed", () => {
    const table = seatTable();
    const facts = {
      ...table.facts,
      ofUser: (): Read<readonly number[]> => ({ kind: "unreadable", reason: "refused" }),
    };
    expect(sweep({ facts }, { id: SCOPE, budget: ROOMY }).kind).toBe("unreadable");
  });
});
