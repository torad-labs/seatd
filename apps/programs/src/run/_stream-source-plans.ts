import { cap, scope } from "@seatd/program/capabilities";
import { type CheckObjective, on, type ProgramPlan, program, reduce, spec } from "@seatd/program/program";
import { compileProgram } from "@seatd/program/reactions";

const TIMEOUT_MS = 10_000;
const PLAN_LIMIT = 6;

const tool = cap.program("tool", {
  cmd: ["client"],
  io: "jsonl",
  actions: { finish: { input: {}, outcomes: { "tool.done": {} } } },
});
const effects = { "tool.finish": { input: {}, outcomes: { "tool.done": {} } } };

function buildTimerUnitPlan(timer: ReturnType<typeof cap.stream>): ProgramPlan {
  const scopes = [
    scope.keyed("ticks", { keyField: "tick", policy: "replace-by-key", events: ["poll.tick"] }),
  ];
  const objective: CheckObjective = {
    action: "tool.finish",
    timeoutMs: TIMEOUT_MS,
    caps: [tool.declaration, timer],
    scopes,
    contract: spec({
      scope: "timer-unit",
      limit: PLAN_LIMIT,
      proof: "tool.done",
      effects,
      emits: { "poll.tick": { tick: "number", at: "number" } },
      awakeables: { "idle.wait": {} },
    }),
  };
  return compileProgram(
    program({
      name: "timer-unit",
      caps: [tool, timer],
      scopes,
      initial: { lastTick: 0 },
      reducers: [reduce({ id: "r-tick", when: "poll.tick" }, { lastTick: "tick" })],
      rules: [
        on({ id: "start", when: "program.started" }, ({ awakeable, request }) =>
          awakeable("idle.wait", { deadlineMs: TIMEOUT_MS, onExpire: request("tool.finish", {}) }),
        ),
        on({ id: "on-idle", when: "idle.wait" }, ({ request }) => request("tool.finish", {})),
        on({ id: "on-done", when: "tool.done" }, ({ stop }) => stop("success")),
        on({ id: "on-tick", when: "poll.tick" }, ({ stop }) => stop("exhausted")),
      ],
    }),
    objective,
  );
}

export { buildTimerUnitPlan };
