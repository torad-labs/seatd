import { expect, test } from "bun:test";
import { barriers, type DrainState, observe } from "./drain-barriers.machine.ts";

const idle: DrainState = { generation: 2, active: [] };
/**
 * Whether a turn is said to be open, by what is open and nothing in transport. With something deferred a turn may be
 * about to open, and an adapter that follows no turns is always so: nothing is said then.
 */
const SAID: Readonly<Record<string, boolean | undefined>> = Object.fromEntries([
  ["turn", true],
  ["prompt", false],
  ["child", false],
  ["subagent", false],
  ["task", false],
]);
test("transport is independent of activity, settlement includes carried input, handover includes descendants", () => {
  expect(barriers(idle, true)).toEqual({ transport: false, settlement: false, handover: false });
  expect(barriers(idle, false)).toEqual({
    transport: true,
    settlement: true,
    handover: true,
    isTurnOpen: false,
  });
  for (const kind of ["turn", "prompt", "deferred", "child", "subagent", "task"] as const) {
    const edge = { generation: 2, kind, id: "reused", phase: "open" } as const;
    const active = observe(idle, edge);
    expect(observe(active, edge)).toEqual(active);
    const isTurnOpen = SAID[kind];
    expect(barriers(active, false)).toEqual({
      transport: true,
      settlement: ["task", "subagent", "child"].includes(kind),
      handover: false,
      ...(isTurnOpen !== undefined && { isTurnOpen }),
    });
    // With something in transport, only an open turn is said.
    expect(barriers(active, true).isTurnOpen).toBe(kind === "turn" || undefined);
    expect(observe(active, { ...edge, generation: 1, phase: "closed" })).toBe(active);
    expect(observe(active, { ...edge, phase: "closed" })).toEqual(idle);
  }
});
