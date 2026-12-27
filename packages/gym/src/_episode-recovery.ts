import { expr } from "@seatd/program/expr";
import { cap } from "@seatd/program/program";
import { authored, input, labels, request, result } from "./_exercise.ts";
import type { Rule } from "./binding.ts";
import type { episode } from "./gym.ts";

interface Recovery {
  readonly form: "world" | "array" | "program";
  readonly path: "rejection" | "service" | "stop" | "shared";
  readonly requests?: number;
  readonly participantLimit?: number;
}

const observation = { epoch: "string", observationVersion: "string" } as const;
const step = { ...observation, terminal: "boolean", answer: "boolean" } as const;
const support = cap.program("support", {
  cmd: ["helper"],
  io: "jsonl",
  actions: {
    diagnose: { input: {}, outcomes: { diagnosed: {} } },
    plan: { input: {}, outcomes: { planned: { again: "boolean" } } },
  },
});

function controls(owner: string, path: Recovery["path"]): Rule[] {
  const start = request("start", input.name, `${owner}.reset`);
  const apply = request("apply", "ready", `${owner}.apply`);
  const plan = request("plan", "rejected", "support.plan");
  const rules: Rule[] = [
    { ...start, intent: { ...start.intent, payload: { subject: expr.event("subject") } } },
    {
      ...request("continue", "step", `${owner}.apply`),
      emits: [result.name],
      ports: { [result.name]: result.schema },
      intent: {
        kind: "match",
        branches: [
          {
            guard: expr.event("terminal"),
            intent: { kind: "emit", port: result.name, payload: { answer: expr.event("answer") } },
          },
          { intent: apply.intent },
        ],
      },
    },
  ];
  if (path === "service" || path === "shared") {
    let retry = plan;
    if (path === "shared") {
      retry = request("diagnose", "rejected", "support.diagnose");
      rules.push(retry, request("resume", "diagnosed", "support.plan"));
    }
    rules.push(
      { ...plan, when: "ready" },
      {
        id: "retry",
        when: "planned",
        requests: [retry.intent.action, apply.intent.action],
        intent: {
          kind: "match",
          branches: [{ guard: expr.event("again"), intent: retry.intent }, { intent: apply.intent }],
        },
      },
    );
  } else {
    rules.push(apply);
    if (path === "rejection") {
      rules.push(plan, request("retry", "planned", apply.intent.action));
    }
  }
  return rules;
}

function recoveryTrial(options: Recovery): ReturnType<typeof episode> {
  const { form, path, requests, participantLimit } = options;
  const actions = {
    reset: { input: input.schema, outcomes: { ready: { ...observation, goalAlreadyMet: "boolean" } } },
    apply: {
      input: observation,
      success: "step",
      outcomes: { ...(path !== "service" && { rejected: {} }), step },
    },
  } as const;
  const world = cap.program("fixture", { io: "jsonl", cmd: ["fixture"], actions });
  const limits = { turns: 2, duration: "1m", ...(requests !== undefined && { requests }) };
  const common = { input, result, world, labels, services: [support], limits };
  if (form === "world") {
    return authored("episode", "trial", { ...common, rules: controls(world.id, path) });
  }
  const replaces = cap.program("source", { io: "jsonl", cmd: ["external"], actions });
  const rules = controls(replaces.id, path);
  if (form === "array") {
    return authored("episode", "trial", { ...common, participant: rules, replaces });
  }
  const participant = { name: "player", rules, reducers: [], initial: {}, limit: participantLimit };
  return authored("episode", "trial", { ...common, participant, replaces });
}

export { recoveryTrial };
