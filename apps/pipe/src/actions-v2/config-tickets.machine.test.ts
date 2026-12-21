import { expect, test } from "bun:test";
import { type Ticket, ticketsAfter } from "./config-tickets.machine.ts";

const desired = { number: 1, key: "model", desired: "initial" } as const;
const pending = ticketsAfter([], desired);
test("duplicate tickets attach, older replies cannot replace a newer setting", () => {
  const newer = ticketsAfter(pending, { ...desired, number: 2, desired: "later" });
  expect(ticketsAfter(newer, desired)).toBe(newer);
  expect(ticketsAfter(newer, { number: 3, status: "applied" })).toBe(newer);
  const applied = ticketsAfter(newer, { number: 2, status: "applied" });
  expect(ticketsAfter(applied, { number: 1, status: "applied" }).at(-1)).toEqual({
    ...desired,
    number: 2,
    desired: "later",
    status: "applied",
  });
  expect(ticketsAfter(applied, { number: 2, status: { kind: "closedBeforeAnswer" } })).toBe(applied);
});
test("terminal failure priority is independent of callback order", () => {
  const failures = [
    { kind: "closedBeforeAnswer" },
    { kind: "launchFailed", words: "spawn" },
    { kind: "refused", words: "agent" },
  ] as const;
  for (const [a, first] of failures.entries()) {
    for (const [b, second] of failures.entries()) {
      const next: readonly Ticket[] = ticketsAfter(ticketsAfter(pending, { number: 1, status: first }), {
        number: 1,
        status: second,
      });
      expect(next[0]?.status).toEqual(failures[Math.max(a, b)]);
      expect(ticketsAfter(next, { number: 1, status: "applied" })).toBe(next);
    }
  }
});
