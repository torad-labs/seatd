import { expect, test } from "bun:test";
import { compile } from "./_compiler.ts";
import { scope } from "./capabilities.types.ts";
import {
  type CheckObjective,
  cap,
  type EvidencePort,
  on,
  program,
  reduce,
  type Source,
  spec,
} from "./program.types.ts";
import { verifyReactions } from "./reactions.policy.ts";

const done = "Done";
const TIMEOUT_MS = 30_000;
const TIMER_INTERVAL_MS = 50;
const PLAN_LIMIT = 4;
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

function invalidStreamCandidates(): readonly ReturnType<typeof cap.stream>[] {
  return [
    cap.stream("bad-timer-missing", { source: "timer", events: ["tick"] }),
    cap.stream("bad-timer-zero", { source: "timer", intervalMs: 0, events: ["tick"] }),
    cap.stream("bad-timer-multi", { source: "timer", intervalMs: TIMER_INTERVAL_MS, events: ["a", "b"] }),
    cap.stream("bad-timer-cmd", {
      source: "timer",
      intervalMs: TIMER_INTERVAL_MS,
      cmd: ["echo"],
      events: ["tick"],
    }),
    cap.stream("bad-cmd-missing", { source: "command", events: ["ev"] }),
    cap.stream("bad-cmd-empty", { source: "command", cmd: [], events: ["ev"] }),
    cap.stream("bad-cmd-interval", {
      source: "command",
      cmd: ["echo"],
      intervalMs: TIMER_INTERVAL_MS,
      events: ["ev"],
    }),
    cap.stream("bad-channels-extra", {
      source: "channels",
      intervalMs: TIMER_INTERVAL_MS,
      events: ["rig.build.done"],
    }),
  ];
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

test("timer and command stream capabilities pin source parameters and reject malformed configurations", () => {
  const tool = cap.program("tool", {
    cmd: ["client"],
    io: "jsonl",
    actions: { finish: { input: {}, outcomes: { [done]: {} } } },
  });
  const timer = cap.stream("heartbeat", {
    source: "timer",
    intervalMs: TIMER_INTERVAL_MS,
    events: ["poll.tick"],
    scope: "ticks",
    keyField: "tick",
  });
  const command = cap.stream("ndjson", {
    source: "command",
    cmd: ["bun", "producer.ts"],
    cwd: "/tmp/work",
    events: ["job.ready", "job.done"],
    scope: "jobs",
  });
  const pinned = compile(
    "caps",
    { action: "tool.finish", timeoutMs: TIMEOUT_MS, caps: [tool.declaration, timer, command] },
    ["tool.finish"],
  );
  expect(pinned?.filter((entry) => entry.kind === "daemon-stream")).toEqual([
    { ...timer, events: ["poll.tick"] },
    { ...command, events: ["job.done", "job.ready"] },
  ]);
  for (const invalid of invalidStreamCandidates()) {
    expect(() =>
      compile("caps", { action: "tool.finish", timeoutMs: TIMEOUT_MS, caps: [tool.declaration, invalid] }, [
        "tool.finish",
      ]),
    ).toThrow("invalid stream capability");
  }
});

function midRunProgram(
  streams: readonly ReturnType<typeof cap.stream>[],
  scopes: NonNullable<CheckObjective["scopes"]>,
): { readonly source: Source; readonly objective: CheckObjective } {
  const tool = cap.program("tool", {
    cmd: ["client"],
    io: "jsonl",
    actions: { step: { input: {}, outcomes: { [done]: {} } } },
  });
  const objective: CheckObjective = {
    action: "tool.step",
    timeoutMs: TIMEOUT_MS,
    caps: [tool.declaration, ...streams],
    scopes,
    contract: spec({
      scope: "midrun",
      limit: PLAN_LIMIT,
      proof: done,
      effects: { "tool.step": { input: {}, outcomes: { [done]: {} } } },
      emits: { "poll.tick": { tick: "number" }, "other.event": { id: "string" } },
      awakeables: { "idle.wait": {} },
    }),
  };
  const builtSource = program({
    name: "midrun-stream",
    caps: [tool, ...streams],
    scopes,
    initial: { ticks: 0 },
    reducers: [reduce({ id: "r-tick", when: "poll.tick" }, { ticks: "tick" })],
    rules: [
      on({ id: "start", when: "program.started" }, ({ awakeable, stop }) =>
        awakeable("idle.wait", { deadlineMs: TIMEOUT_MS, onExpire: stop("exhausted") }),
      ),
      on({ id: "on-idle", when: "idle.wait" }, ({ stop }) => stop("failure")),
      on({ id: "on-tick", when: "poll.tick" }, ({ request }) => request("tool.step", {})),
      on({ id: "on-other", when: "other.event" }, ({ request }) => request("tool.step", {})),
      on({ id: "on-done", when: done }, ({ stop }) => stop("success")),
    ],
  });
  return { source: builtSource, objective };
}

test("mid-run stream scope bindings validate declared keyed scopes and reject ambiguous routing", () => {
  const tickScope = scope.keyed("ticks", {
    keyField: "tick",
    policy: "replace-by-key",
    events: ["poll.tick"],
  });
  const otherScope = scope.keyed("others", {
    keyField: "id",
    policy: "replace-by-key",
    events: ["other.event"],
  });
  const validPair = midRunProgram(
    [
      cap.stream("hb", {
        source: "timer",
        intervalMs: TIMER_INTERVAL_MS,
        events: ["poll.tick"],
        scope: "ticks",
      }),
    ],
    [tickScope, otherScope],
  );
  const compiled = compile("program", validPair.source, validPair.objective);
  expect(verifyReactions(JSON.parse(JSON.stringify(compiled)), compiled.objective)).toEqual(compiled);

  const rejectedCases = [
    {
      streams: [
        cap.stream("hb", {
          source: "timer",
          intervalMs: TIMER_INTERVAL_MS,
          events: ["poll.tick"],
          scope: "unknown",
        }),
      ],
      scopes: [tickScope, otherScope],
      expected: "requires a declared keyed scope",
    },
    {
      streams: [
        cap.stream("hb", {
          source: "timer",
          intervalMs: TIMER_INTERVAL_MS,
          events: ["other.event"],
          scope: "ticks",
        }),
      ],
      scopes: [tickScope, otherScope],
      expected: "keyed scope ticks",
    },
    {
      streams: [cap.stream("raw", { source: "channels", events: ["unscoped.signal"], keyField: "channel" })],
      scopes: [tickScope, otherScope],
      expected: "keyField requires a matching keyed scope",
    },
    {
      streams: [cap.stream("hb", { source: "timer", intervalMs: TIMER_INTERVAL_MS, events: ["poll.tick"] })],
      scopes: [tickScope, { ...tickScope, id: "ticksCopy" }, otherScope],
      expected: "ambiguous keyed scope",
    },
  ];
  for (const rejected of rejectedCases) {
    const candidate = midRunProgram(rejected.streams, rejected.scopes);
    expect(() => compile("program", candidate.source, candidate.objective)).toThrow(rejected.expected);
  }
});
