import { describe, expect, test } from "bun:test";
import { createSessionTable } from "./_session-table.ts";
import { descendantsOf } from "./process-tree.ts";

/** The walk of a process's tree, over a scripted table: what it finds, in what order, and where it stops. */

const LEADER = 10;
const CHILD = 11;
const SECOND_CHILD = 12;
const GRANDCHILD = 13;
const STRANGER = 14;
const ROOMY = 64;

function roomy(): { readonly processes: number; readonly until: number; now(): number } {
  return { processes: ROOMY, until: Number.MAX_SAFE_INTEGER, now: () => 0 };
}

/** A leader with two children, the first of which has a child, and a stranger beside them. */
function family(): ReturnType<typeof createSessionTable> {
  const table = createSessionTable();
  table.put({ pid: LEADER });
  table.put({ pid: CHILD, parent: LEADER });
  table.put({ pid: SECOND_CHILD, parent: LEADER });
  table.put({ pid: GRANDCHILD, parent: CHILD });
  table.put({ pid: STRANGER });
  return table;
}

describe("the walk of a process's tree", () => {
  test("finds the process first and every descendant once, breadth first, and no stranger", () => {
    const read = descendantsOf(family().facts, { root: LEADER, budget: roomy() });
    expect(read).toEqual({ kind: "known", value: [LEADER, CHILD, SECOND_CHILD, GRANDCHILD] });
  });

  test("finds nothing for a process that is gone", () => {
    expect(descendantsOf(family().facts, { root: STRANGER + 1, budget: roomy() })).toEqual({
      kind: "known",
      value: [],
    });
  });

  test("past its count or its time is unreadable, never a short list", () => {
    const { facts } = family();
    const few = descendantsOf(facts, { root: LEADER, budget: { ...roomy(), processes: 2 } });
    const late = descendantsOf(facts, { root: LEADER, budget: { ...roomy(), until: -1 } });
    expect([few.kind, late.kind]).toEqual(["unreadable", "unreadable"]);
  });

  test("a read the host refused makes it unreadable", () => {
    const table = family();
    const facts = {
      ...table.facts,
      children: (pid: number) => {
        if (pid === CHILD) {
          return { kind: "unreadable", reason: "refused" } as const;
        }
        return table.facts.children(pid);
      },
    };
    expect(descendantsOf(facts, { root: LEADER, budget: roomy() }).kind).toBe("unreadable");
  });
});
