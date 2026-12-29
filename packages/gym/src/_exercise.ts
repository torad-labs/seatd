import { expr } from "@seatd/program/expr";
import { evalExpr } from "@seatd/program/expr-eval";
import {
  type Binding,
  type Controller,
  type ControllerIntent,
  cap,
  type Effect,
  type EmitIntent,
  type Fields,
  type Port,
  port,
  program,
  type RequestIntent,
  type Source,
} from "@seatd/program/program";
import type { Rule } from "./binding.ts";
import type { ExerciseConfig, episode, exercise, GradingSuite } from "./gym.ts";

const input: Port = port("Candidate", { subject: "string" });
const result: Port = port("Finding", { answer: "boolean" });
const verified: Port = port("Verified", {
  reward: "number",
  evidence: "string",
  cleaned: "boolean",
  end: "string",
});
const missing: Port = port("Missing", { reason: "string" });
const inspect: Effect = { input: input.schema, outcomes: { report: result.schema } };
const production: Binding<{ inspect: Effect }> = cap.program("production", {
  io: "jsonl",
  cmd: ["real-command"],
  actions: { inspect },
});
const fixture = cap.program("fixture", { io: "jsonl", cmd: ["isolated"], actions: { inspect } });
const examiner = cap.program("judge", {
  cmd: ["check"],
  actions: {
    grade: {
      input: result.schema,
      outcomes: { [verified.name]: verified.schema, [missing.name]: missing.schema },
    },
  },
});
const labels: GradingSuite = { examiner, verified, missing };
const review: readonly [
  Controller & { intent: RequestIntent },
  Controller & { intent: EmitIntent; ports: Readonly<Record<string, Port["schema"]>> },
] = [
  {
    id: "inspect",
    when: input.name,
    requests: [production.actions.inspect.key],
    intent: {
      kind: "request",
      action: production.actions.inspect.key,
      cap: production.id,
      reads: {},
      payload: { subject: expr.event("subject") },
    },
  },
  {
    id: "report",
    when: "report",
    emits: [result.name],
    ports: { [result.name]: result.schema },
    intent: { kind: "emit", port: result.name, payload: { answer: expr.event("answer") } },
  },
] as const;
const config: ExerciseConfig = {
  participant: review,
  input,
  result,
  replaces: production,
  world: fixture,
  labels,
};

function hosted(trial: ReturnType<typeof exercise>): Source {
  const open: Controller & { ports: Record<string, Port["schema"]> } = {
    id: "host.start",
    when: "program.started",
    emits: [trial.open.name],
    ports: { [trial.open.name]: trial.open.schema },
    intent: { kind: "emit", port: trial.open.name, payload: { subject: expr.event("subject") } },
  };
  return program({
    ...trial,
    name: "host",
    rules: [
      open,
      ...trial.rules,
      { id: "host.complete", when: trial.graded.name, intent: { kind: "stop", disposition: "success" } },
      { id: "host.failed", when: trial.incomplete.name, intent: { kind: "stop", disposition: "failure" } },
    ],
  });
}

function nextState(
  trial: Pick<ReturnType<typeof episode>, "rules">,
  prior: Fields,
  when: string,
  event: Fields,
): Fields {
  const state = { ...prior };
  for (const rule of trial.rules) {
    if (rule.when === when && "patch" in rule) {
      for (const [key, field] of Object.entries(rule.patch)) {
        const value = event[field];
        if (value === undefined) {
          throw new Error("Missing world field");
        }
        state[key] = value;
      }
      for (const [key, expression] of Object.entries(rule.compute ?? {})) {
        state[key] = evalExpr(expression, { state: prior, event });
      }
    }
  }
  return state;
}

function transition(
  trial: Pick<ReturnType<typeof episode>, "rules">,
  prior: Fields,
  when: string,
  event: Fields,
): { state: Fields; intent: ControllerIntent } {
  const state = nextState(trial, prior, when, event);
  for (const rule of trial.rules) {
    if (rule.when === when && "intent" in rule) {
      if (rule.intent.kind !== "match") {
        return { state, intent: rule.intent };
      }
      for (const branch of rule.intent.branches) {
        if (!branch.guard || evalExpr(branch.guard, { state, event }) === true) {
          return { state, intent: branch.intent };
        }
      }
    }
  }
  throw new Error("No transition");
}

// Only the expanded data crosses from the authoring process to the host.
function authored<T>(
  kind: "episode" | "exercise" | "lesson" | "prepare" | "view",
  name: string,
  options: unknown,
): T {
  const author = Bun.spawnSync({
    cmd: [
      process.execPath,
      "-e",
      `import { exercise, episode, lesson, prepare, view, capture, labels } from "@seatd/gym";
      const { kind, name, config } = await Bun.stdin.json();
      const create = { exercise, episode, lesson, prepare, view }[kind];
      if (kind === "view") {
        config.capture = capture(["decisions", "receipts"]);
        config.rules = labels(config.rules);
      }
      console.log(JSON.stringify(create(name, config)));`,
    ],
    cwd: import.meta.dir,
    stdin: new TextEncoder().encode(JSON.stringify({ kind, name, config: options })),
  });
  if (!author.success) {
    throw new Error(author.stderr.toString());
  }
  return JSON.parse(author.stdout.toString());
}

function request(id: string, when: string, action: string): Rule & { intent: RequestIntent } {
  return { id, when, requests: [action], intent: { kind: "request", action, reads: {} } };
}

function builderTrial(): { trial: ReturnType<typeof episode>; limits: { turns: number; duration: string } } {
  const observation = { epoch: "string", observationVersion: "string" } as const;
  const world = cap.program("world", {
    io: "jsonl",
    cmd: ["fixture"],
    actions: {
      reset: { input: input.schema, outcomes: { ready: { ...observation, goalAlreadyMet: "boolean" } } },
      look: { input: {}, outcomes: { inspected: observation } },
      apply: {
        input: observation,
        outcomes: { step: { ...observation, ...result.schema, terminal: "boolean" } },
      },
    },
  });
  const builder = cap.program("builder", {
    io: "jsonl",
    cmd: ["prepare"],
    actions: { prepare: { input: {}, outcomes: { built: {} } } },
  });
  const build = request("build", "ready", "builder.prepare");
  const closed = "Closed";
  const rules = [
    build,
    request("look", "built", "world.look"),
    request("apply", "inspected", "world.apply"),
    {
      ...request("repeat", "step", "builder.prepare"),
      emits: [closed],
      ports: { [closed]: result.schema },
      intent: {
        kind: "match",
        branches: [
          {
            guard: expr.event("terminal"),
            intent: { kind: "emit", port: closed, payload: { answer: expr.event("answer") } },
          },
          { intent: build.intent },
        ],
      },
    },
  ];
  const limits = { turns: 2, duration: "1m" };
  const trial = authored<ReturnType<typeof episode>>("episode", "session", {
    world,
    builder,
    rules,
    labels,
    limits,
  });
  return { trial, limits };
}

export {
  authored,
  builderTrial,
  config,
  hosted,
  input,
  inspect,
  labels,
  production,
  request,
  result,
  review,
  transition,
  verified,
};
