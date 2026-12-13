import { expect, test } from "bun:test";
import { groupChanges } from "./fleet-changes.policy.ts";

test("a prefix shared by different objects is ambiguous even across roots; an exact report still resolves", () => {
  const length = 40;
  const first = "123abcd".padEnd(length, "0");
  const second = "123abcd".padEnd(length, "1");
  const task = { id: "one", attempt: 1, state: "reported", seat: "worker", artifact: "123ABCD" };
  const changes = groupChanges(
    [task, { ...task, id: "two", artifact: first }, { ...task, id: "three", artifact: null }],
    new Map([
      [first, ["a"]],
      [second, ["b"]],
    ]),
  );
  expect(changes.omitted).toEqual([
    { ...task, reason: "ambiguous Git object ID" },
    { ...task, id: "three", artifact: null, reason: "no reported artifact" },
  ]);
  expect(changes.groups).toEqual([
    { commit: first, repos: ["a"], tasks: [{ ...task, id: "two", artifact: first }] },
  ]);
});
