import { expect, test } from "bun:test";
import { createContainmentMembershipMemory } from "./containment-membership.memory.ts";

import type { MemberBudget } from "./containment-membership.port.ts";

const KEY = { id: "scope", leader: 2000 };
const CHILD = 2001;
const BUDGET: MemberBudget = { processes: 2 };

test("changing members preserves the scope mark, but reusing the id after teardown does not", () => {
  const membership = createContainmentMembershipMemory();
  const mark = (): string => {
    const read = membership.members(KEY, BUDGET);
    if (read.kind !== "known") {
      throw new Error("expected a live scope");
    }
    return read.value.mark;
  };
  membership.place(KEY.id, [KEY.leader]);
  const first = mark();
  membership.place(KEY.id, [CHILD, KEY.leader]);
  expect(membership.members(KEY, BUDGET)).toEqual({
    kind: "known",
    value: { mark: first, pids: [KEY.leader, CHILD] },
  });
  membership.end(KEY.id);
  expect(membership.membership(KEY, KEY.leader)).toBe("outside");
  membership.place(KEY.id, [KEY.leader]);
  expect(mark()).not.toBe(first);
  expect(membership.membership(KEY, CHILD)).toBe("outside");
});
