import { describe, expect, test } from "bun:test";
import { createSessionTable, type SessionTable } from "./_session-table.ts";
import type {
  ContainmentWorld,
  NestedContainments,
  Stray,
  StrayContainment,
  WorldContainment,
  WorldLaunch,
} from "./containment-membership.contract.ts";
import { containmentMembershipContract } from "./containment-membership.contract.ts";
import type { Read } from "./process-facts.port.ts";
import { createSessionMembership, sweep } from "./session-membership.ts";

/*
 * Session containment's membership over a scripted process table (.dev/plans/macos-support, milestone 10): the
 * contract, and the order of its three kinds of evidence, each case a table of its own.
 */

const FIRST_PID = 4000;
const NO_SUCH_PID = 999_999;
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
const STRANGER = 17;
const TREE_CHILD = 20;
const TERMINAL_MATE = 21;
const NESTED_LEADER = 22;
const NESTED_CHILD = 23;
/** What was started on the terminal in place of a starter that died, as a daemon run again in its shell. */
const STARTERS_SUCCESSOR = 24;
const NOT_PLACED = 31;
const CARRIER = 40;
const CARRIER_CHILD = 41;
const OTHER_CARRIER = 42;

/** Puts a process that strays from `leader` as asked, and answers its pid. */
function strayIn(
  table: SessionTable,
  stray: { readonly pid: number; readonly how: Stray; readonly leader: number; readonly id: string },
): number {
  if (stray.how === "ownSession") {
    table.put({ pid: stray.pid, parent: stray.leader, scope: stray.id });
  } else if (stray.how === "orphaned") {
    table.put({ pid: stray.pid, scope: stray.id });
  } else {
    table.put({ pid: stray.pid });
  }
  return stray.pid;
}

/** The pids and ids a world hands out, each once. */
function counters(): { pid(): number; idOf(role: string): string } {
  const next = { pid: FIRST_PID, id: 0 };
  return {
    pid: (): number => {
      next.pid += 1;
      return next.pid;
    },
    idOf: (role: string): string => {
      next.id += 1;
      return `seatd-spawn-${role}-${next.id}.scope`;
    },
  };
}

/** A world over a scripted table: a containment is a leader and its processes carrying its id. */
function tableWorld(): ContainmentWorld {
  const table = createSessionTable();
  const { pid, idOf } = counters();
  const removing = (pids: readonly number[]) => (): Promise<void> => {
    for (const one of pids) {
      table.facts.remove(one);
    }
    return Promise.resolve();
  };
  return {
    membership: createSessionMembership({ facts: table.facts }),
    contain: (id?: string): Promise<WorldContainment> => {
      const made = { id: id ?? idOf("contract"), leader: pid(), child: pid() };
      table.put({ pid: made.leader, scope: made.id });
      table.put({ pid: made.child, parent: made.leader, scope: made.id });
      return Promise.resolve({ ...made, end: removing([made.leader, made.child]) });
    },
    launch: (): Promise<WorldLaunch> => {
      const launched = { id: idOf("launch"), pid: pid() };
      table.put({ pid: launched.pid, scope: launched.id });
      return Promise.resolve({ ...launched, hasWrapper: false, end: removing([launched.pid]) });
    },
    stray: (how: Stray): Promise<StrayContainment> => {
      const [id, leader] = [idOf("stray"), pid()];
      table.put({ pid: leader, scope: id });
      return Promise.resolve({ id, leader, stray: strayIn(table, { pid: pid(), how, leader, id }) });
    },
    nest: (): Promise<NestedContainments> => {
      const outer = { id: idOf("outer"), leader: pid() };
      const inner = { id: idOf("inner"), pid: pid() };
      table.put({ pid: outer.leader, scope: outer.id });
      table.put({ pid: inner.pid, parent: outer.leader, scope: inner.id });
      return Promise.resolve({ outer, inner });
    },
    outsider: (): Promise<number> => {
      const outsider = pid();
      table.put({ pid: outsider });
      return Promise.resolve(outsider);
    },
    absentPid: (): number => NO_SUCH_PID,
    end: (): Promise<void> => Promise.resolve(),
  };
}

containmentMembershipContract("session containment, over a scripted table", tableWorld);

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
    expect(createSessionMembership({ facts: table.facts }).membership(KEY, OTHERS_MEMBER)).toBe("outside");
  });

  test("a hidden environment on the seat's own terminal is inside, under a dead parent too", () => {
    const table = seatTable();
    table.put({ pid: ON_TERMINAL, terminal: TERMINAL, isHidden: true });
    expect(createSessionMembership({ facts: table.facts }).membership(KEY, ON_TERMINAL)).toBe("inside");
  });

  test("a terminal the leader shares with its parent is not the seat's, and proves nothing", () => {
    const table = createSessionTable();
    table.put({ pid: STARTER, terminal: TERMINAL });
    table.put({ pid: LEADER, parent: STARTER, terminal: TERMINAL, scope: SCOPE });
    table.put({ pid: ON_TERMINAL, terminal: TERMINAL, isHidden: true });
    table.put({ pid: ALSO_ON_TERMINAL, terminal: TERMINAL });
    const membership = createSessionMembership({ facts: table.facts });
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

  test("a readable environment with no id, off the terminal and not below the leader, is outside", () => {
    const table = seatTable();
    table.put({ pid: STRANGER });
    expect(createSessionMembership({ facts: table.facts }).membership(KEY, STRANGER)).toBe("outside");
  });
});

describe("session containment's leader", () => {
  test("is placed by its own variable alone: hidden is unknown, another's is outside, gone is outside", () => {
    const hidden = createSessionTable();
    hidden.put({ pid: LEADER, isHidden: true });
    const elsewhere = createSessionTable();
    elsewhere.put({ pid: LEADER, scope: OTHER_SCOPE });
    const gone = createSessionTable();
    const answers = [hidden, elsewhere, gone].map((table) =>
      createSessionMembership({ facts: table.facts }).membership(KEY, LEADER),
    );
    expect(answers).toEqual(["unknown", "outside", "outside"]);
  });

  test("has as members itself, its terminal and its tree, less a nested scope and what that started", () => {
    const table = seatTable();
    table.put({ pid: TREE_CHILD, parent: LEADER, isHidden: true });
    table.put({ pid: TERMINAL_MATE, terminal: TERMINAL, isHidden: true });
    table.put({ pid: NESTED_LEADER, parent: LEADER, scope: OTHER_SCOPE });
    table.put({ pid: NESTED_CHILD, parent: NESTED_LEADER, isHidden: true });
    const read = createSessionMembership({ facts: table.facts }).members(KEY, ROOMY);
    expect(read.kind === "known" && read.value.pids).toEqual([LEADER, TREE_CHILD, TERMINAL_MATE]);
  });

  test("hidden, still has its members read, since the daemon placed it; one placed nowhere has none", () => {
    const table = createSessionTable();
    table.put({ pid: LEADER, isHidden: true });
    table.put({ pid: TREE_CHILD, parent: LEADER, isHidden: true });
    table.put({ pid: NOT_PLACED });
    const membership = createSessionMembership({ facts: table.facts });
    const read = membership.members(KEY, ROOMY);
    expect(read.kind === "known" && read.value.pids).toEqual([LEADER, TREE_CHILD]);
    expect(membership.members({ id: SCOPE, leader: NOT_PLACED }, ROOMY).kind).toBe("unreadable");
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

  test("finds a hidden leader the daemon names, and its tree, which no variable shows", () => {
    const table = createSessionTable();
    table.put({ pid: LEADER, terminal: TERMINAL, isHidden: true });
    table.put({ pid: TREE_CHILD, parent: LEADER, isHidden: true });
    const unnamed = sweep({ facts: table.facts }, { id: SCOPE, budget: ROOMY });
    const named = sweep({ facts: table.facts }, { id: SCOPE, leader: LEADER, budget: ROOMY });
    expect([unnamed, named]).toEqual([
      { kind: "known", value: [] },
      { kind: "known", value: [LEADER, TREE_CHILD] },
    ]);
  });

  test("leaves a named leader whose environment shows no id, which is another process now", () => {
    const table = createSessionTable();
    table.put({ pid: LEADER });
    table.put({ pid: TREE_CHILD, parent: LEADER });
    const swept = sweep({ facts: table.facts }, { id: SCOPE, leader: LEADER, budget: ROOMY });
    expect(swept).toEqual({ kind: "known", value: [] });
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
