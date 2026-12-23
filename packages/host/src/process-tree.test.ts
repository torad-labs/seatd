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

function roomy(): { readonly processes: number } {
  return { processes: ROOMY };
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
  test("a full breadth-first tree or no partial result, even as the budget and root disappear", () => {
    const { facts } = family();
    const walk = (budget = roomy()): ReturnType<typeof descendantsOf> =>
      descendantsOf(facts, { root: LEADER, budget });
    const limited = walk({ processes: 2 });
    expect(limited.kind === "unreadable" && limited.reason).toContain("more than its budget can read");
    expect(walk()).toEqual({ kind: "known", value: [LEADER, CHILD, SECOND_CHILD, GRANDCHILD] });
    facts.remove(LEADER);
    expect(walk()).toEqual({ kind: "known", value: [] });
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
