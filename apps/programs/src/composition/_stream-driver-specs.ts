import { cap, scope } from "@seatd/program/capabilities";
import { expr } from "@seatd/program/expr";
import { type CheckObjective, on, program, reduce, spec } from "@seatd/program/program";
import { compileProgram, type Source } from "@seatd/program/reactions";
import type { JsonObject } from "@seatd/protocol/json-value.types";

const TIMEOUT_MS = 45_000;
/** Always overdue by the time the run looks, so a wake that is set too late shows as a run that stops. */
const TIMER_INTERVAL_MS = 1;
const PLAN_LIMIT = 12;
const TARGET_STEP_COUNT = 3;

interface CompiledSpec {
  readonly plan: JsonObject;
  readonly objective: JsonObject;
}

function compileSpec(source: Source, objective: CheckObjective): CompiledSpec {
  return {
    plan: JSON.parse(JSON.stringify(compileProgram(source, objective))),
    objective: JSON.parse(JSON.stringify(objective)),
  };
}

function recordWorkerCap(
  cwd: string,
  workerPath: string,
): ReturnType<
  typeof cap.program<{
    readonly record: {
      readonly input: { readonly label: "string" };
      readonly stdio: { readonly stdin: "json" };
      readonly outcomes: {
        readonly "worker.recorded": { readonly label: "string" };
        readonly "worker.failed": Record<string, never>;
      };
    };
  }>
> {
  return cap.program("worker", {
    cmd: [process.execPath, workerPath],
    cwd,
    actions: {
      record: {
        input: { label: "string" },
        stdio: { stdin: "json" },
        outcomes: { "worker.recorded": { label: "string" }, "worker.failed": {} },
      },
    },
  });
}

function timerAndChannelRules(): Source["rules"] {
  return [
    on({ id: "start", when: "program.started" }, ({ awakeable, stop }) =>
      awakeable("poll.tick", { deadlineMs: TIMEOUT_MS, onExpire: stop("exhausted") }),
    ),
    on({ id: "on-tick", when: "poll.tick", reads: ["recorded"] }, ({ match, awakeable, request, stop }) =>
      match([
        {
          guard: expr.eq(expr.state("recorded"), expr.lit("tick")),
          intent: awakeable("idle.wait", { deadlineMs: TIMEOUT_MS, onExpire: stop("exhausted") }),
        },
        {
          intent: request("worker.record", {}, { payload: { label: expr.lit("tick") } }),
        },
      ]),
    ),
    on({ id: "on-sig", when: "rig.train.succeeded" }, ({ request }) =>
      request("worker.record", {}, { payload: { label: expr.event("topic") } }),
    ),
    on({ id: "on-recorded", when: "worker.recorded", reads: ["lastSignal"] }, ({ match, awakeable, stop }) =>
      match([
        {
          guard: expr.eq(expr.state("lastSignal"), expr.lit("succeeded")),
          intent: stop("success"),
        },
        {
          intent: awakeable("poll.tick", { deadlineMs: TIMEOUT_MS, onExpire: stop("exhausted") }),
        },
      ]),
    ),
    on({ id: "on-idle", when: "idle.wait" }, ({ stop }) => stop("failure")),
    on({ id: "on-failed", when: "worker.failed" }, ({ stop }) => stop("failure")),
  ];
}

function buildTimerAndChannelSpec(cwd: string, workerPath: string): CompiledSpec {
  const worker = recordWorkerCap(cwd, workerPath);
  const timer = cap.stream("heartbeat", {
    source: "timer",
    intervalMs: TIMER_INTERVAL_MS,
    events: ["poll.tick"],
  });
  const rigChannels = cap.stream("rigSignals", {
    source: "channels",
    events: ["rig.train.succeeded"],
    scope: "signals",
    keyField: "topic",
  });
  const scopes = [
    scope.keyed("signals", { keyField: "topic", policy: "replace-by-key", events: ["rig.train.succeeded"] }),
  ];
  const objective: CheckObjective = {
    action: "worker.record",
    timeoutMs: TIMEOUT_MS,
    caps: [worker.declaration, timer, rigChannels],
    scopes,
    contract: spec({
      scope: "timer-channel",
      limit: PLAN_LIMIT,
      proof: "worker.recorded",
      effects: {
        "worker.record": {
          input: { label: "string" },
          outcomes: { "worker.recorded": { label: "string" }, "worker.failed": {} },
        },
      },
      emits: { "rig.train.succeeded": { channel: "string", topic: "string", signal: "string" } },
      awakeables: { "poll.tick": { tick: "number", at: "number" }, "idle.wait": {} },
    }),
  };
  const source = program({
    name: "timer-channel-prog",
    caps: [worker, timer, rigChannels],
    scopes,
    initial: { recorded: "", lastSignal: "" },
    reducers: [
      reduce({ id: "r-recorded", when: "worker.recorded" }, { recorded: "label" }),
      reduce({ id: "r-sig", when: "rig.train.succeeded" }, { lastSignal: "signal" }),
    ],
    rules: timerAndChannelRules(),
  });
  return compileSpec(source, objective);
}

function ndjsonBurstRules(): Source["rules"] {
  return [
    on({ id: "start", when: "program.started" }, ({ request }) =>
      request("worker.processTask", {}, { payload: { taskId: expr.lit("boot"), seqNum: expr.lit(0) } }),
    ),
    on({ id: "on-arrived", when: "task.arrived" }, ({ request }) =>
      request(
        "worker.processTask",
        {},
        { payload: { taskId: expr.event("taskId"), seqNum: expr.event("seqNum") } },
      ),
    ),
    on({ id: "on-done", when: "task.done", reads: ["processedCount"] }, ({ match, awakeable, stop }) =>
      match([
        {
          guard: expr.gte(expr.state("processedCount"), expr.lit(TARGET_STEP_COUNT + 1)),
          intent: stop("success"),
        },
        {
          intent: awakeable("idle.wait", { deadlineMs: TIMEOUT_MS, onExpire: stop("exhausted") }),
        },
      ]),
    ),
    on({ id: "on-idle", when: "idle.wait" }, ({ stop }) => stop("failure")),
    on({ id: "on-failed", when: "task.failed" }, ({ stop }) => stop("failure")),
  ];
}

function buildNdjsonBurstSpec(cwd: string, workerPath: string, producerPath: string): CompiledSpec {
  const worker = cap.program("worker", {
    cmd: [process.execPath, workerPath],
    cwd,
    actions: {
      processTask: {
        input: { taskId: "string", seqNum: "number" },
        stdio: { stdin: "json" },
        outcomes: { "task.done": { processedCount: "number" }, "task.failed": {} },
      },
    },
  });
  const feed = cap.stream("tasksFeed", {
    source: "command",
    cmd: [process.execPath, producerPath],
    cwd,
    events: ["task.arrived"],
    scope: "tasks",
    keyField: "key",
  });
  const scopes = [
    scope.keyed("tasks", { keyField: "taskId", policy: "replace-by-key", events: ["task.arrived"] }),
  ];
  const objective: CheckObjective = {
    action: "worker.processTask",
    timeoutMs: TIMEOUT_MS,
    caps: [worker.declaration, feed],
    scopes,
    contract: spec({
      scope: "ndjson-burst",
      limit: PLAN_LIMIT,
      proof: "task.done",
      effects: {
        "worker.processTask": {
          input: { taskId: "string", seqNum: "number" },
          outcomes: { "task.done": { processedCount: "number" }, "task.failed": {} },
        },
      },
      emits: { "task.arrived": { taskId: "string", seqNum: "number" } },
      awakeables: { "idle.wait": {} },
    }),
  };
  const source = program({
    name: "ndjson-burst-prog",
    caps: [worker, feed],
    scopes,
    initial: { processedCount: 0 },
    reducers: [reduce({ id: "r-done", when: "task.done" }, { processedCount: "processedCount" })],
    rules: ndjsonBurstRules(),
  });
  return compileSpec(source, objective);
}

function buildDaemonEventsSpec(cwd: string, workerPath: string): CompiledSpec {
  const worker = recordWorkerCap(cwd, workerPath);
  const fleetEvents = cap.stream("fleet", {
    source: "daemon-events",
    events: ["spawned", "exit"],
    scope: "seats",
    keyField: "seat",
  });
  const scopes = [
    scope.keyed("seats", { keyField: "seat", policy: "replace-by-key", events: ["spawned", "exit"] }),
  ];
  const objective: CheckObjective = {
    action: "worker.record",
    timeoutMs: TIMEOUT_MS,
    caps: [worker.declaration, fleetEvents],
    scopes,
    contract: spec({
      scope: "daemon-midrun",
      limit: PLAN_LIMIT,
      proof: "worker.recorded",
      effects: {
        "worker.record": {
          input: { label: "string" },
          outcomes: { "worker.recorded": { label: "string" }, "worker.failed": {} },
        },
      },
      emits: {
        spawned: { seat: "string", io: "string" },
        exit: { seat: "string", exitCode: { kind: "nullable", of: "number" } },
      },
      awakeables: { "idle.wait": {} },
    }),
  };
  const source = program({
    name: "daemon-midrun-prog",
    caps: [worker, fleetEvents],
    scopes,
    initial: { exitedSeat: "" },
    reducers: [reduce({ id: "r-exit", when: "exit" }, { exitedSeat: "seat" })],
    rules: [
      on({ id: "start", when: "program.started" }, ({ awakeable, stop }) =>
        awakeable("idle.wait", { deadlineMs: TIMEOUT_MS, onExpire: stop("exhausted") }),
      ),
      on({ id: "on-spawn", when: "spawned" }, ({ awakeable, stop }) =>
        awakeable("idle.wait", { deadlineMs: TIMEOUT_MS, onExpire: stop("exhausted") }),
      ),
      on({ id: "on-exit", when: "exit" }, ({ match, awakeable, request, stop }) =>
        match([
          {
            guard: expr.eq(expr.event("seat"), expr.lit("observed-worker")),
            intent: request("worker.record", {}, { payload: { label: expr.event("seat") } }),
          },
          { intent: awakeable("idle.wait", { deadlineMs: TIMEOUT_MS, onExpire: stop("exhausted") }) },
        ]),
      ),
      on({ id: "on-recorded", when: "worker.recorded" }, ({ stop }) => stop("success")),
      on({ id: "on-idle", when: "idle.wait" }, ({ stop }) => stop("failure")),
      on({ id: "on-failed", when: "worker.failed" }, ({ stop }) => stop("failure")),
    ],
  });
  return compileSpec(source, objective);
}

export type { CompiledSpec };
export {
  buildDaemonEventsSpec,
  buildNdjsonBurstSpec,
  buildTimerAndChannelSpec,
  compileSpec,
  recordWorkerCap,
  TARGET_STEP_COUNT,
};
