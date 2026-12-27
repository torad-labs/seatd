import { expect, test } from "bun:test";
import { compile } from "./_compiler.ts";
import { cap, type EvidencePort, on, program, type Source } from "./program.types.ts";
import { verifyReactions } from "./reactions.policy.ts";

const done = "Done";
const opened = { id: "first", producer: "events", generation: 1, after: [], event: "opened" };
const closed = { id: "last", producer: "events", generation: 1, after: [], event: "closed" };
function source(requires: readonly EvidencePort[]): Source {
  const tool = cap.program("tool", {
    cmd: ["client"],
    io: "jsonl",
    actions: { finish: { input: {}, outcomes: { [done]: {} } } },
  });
  const events = cap.stream("events", { source: "process-events", events: ["opened", "closed"] });
  return program({
    name: "watch",
    caps: [tool, events],
    requires,
    rules: [
      on({ id: "start", when: "program.started" }, ({ request }) => request("tool.finish", {})),
      on({ id: "finish", when: done }, ({ stop }) => stop("success")),
    ],
  });
}

test("evidence keeps its stream event binding through normalization and verification", () => {
  const plan = compile("program", source([closed, opened]));
  expect(plan.objective.requires).toEqual([opened, closed]);
  expect(verifyReactions(JSON.parse(JSON.stringify(plan)), plan.objective)).toEqual(plan);
  const { event: _event, ...unbound } = opened;
  expect(() => compile("program", source([unbound, closed]))).toThrow("matching event");
  expect(() => compile("program", source([{ ...opened, event: "unknown" }]))).toThrow("matching event");
  expect(compile("program", source([{ ...unbound, id: "opened" }])).objective.requires?.[0]?.id).toBe(
    "opened",
  );
});
