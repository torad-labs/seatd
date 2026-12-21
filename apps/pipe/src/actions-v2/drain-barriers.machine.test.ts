import { expect, test } from "bun:test";
import { barriers, type DrainState, observe } from "./drain-barriers.machine.ts";

const idle: DrainState = { generation: 2, active: [] };
test("transport is independent of activity, settlement includes carried input, handover includes descendants", () => {
  expect(barriers(idle, true)).toEqual({ transport: false, settlement: false, handover: false });
  expect(barriers(idle, false)).toEqual({ transport: true, settlement: true, handover: true });
  for (const kind of ["turn", "prompt", "deferred", "child", "subagent", "task"] as const) {
    const edge = { generation: 2, kind, id: "reused", phase: "open" } as const;
    const active = observe(idle, edge);
    expect(observe(active, edge)).toEqual(active);
    expect(barriers(active, false)).toEqual({
      transport: true,
      settlement: ["task", "subagent", "child"].includes(kind),
      handover: false,
    });
    expect(observe(active, { ...edge, generation: 1, phase: "closed" })).toBe(active);
    expect(observe(active, { ...edge, phase: "closed" })).toEqual(idle);
  }
});
