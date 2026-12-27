import { expr } from "@seatd/program/expr";
import { cap, type Reducer } from "@seatd/program/program";
import { authored, input, labels, request, result } from "./_exercise.ts";
import type { Rule } from "./binding.ts";
import type { episode } from "./gym.ts";

const observation = { epoch: "string", observationVersion: "string" } as const;
const actions = {
  reset: { input: input.schema, outcomes: { ready: { ...observation, goalAlreadyMet: "boolean" } } },
  apply: { input: observation, outcomes: { step: { ...observation, terminal: "boolean" } } },
} as const;
const world = cap.program("fixture", { io: "jsonl", cmd: ["fixture"], actions });
const replaces = cap.program("live", { io: "jsonl", cmd: ["external"], actions });
const assistant = cap.program("support", {
  io: "jsonl",
  cmd: ["support"],
  actions: {
    refine: { input: {}, outcomes: { refined: {} } },
    plan: { input: {}, outcomes: { planned: {} } },
    summarize: { input: {}, outcomes: { summary: result.schema } },
  },
});
const reset = request("start", input.name, "live.reset");
const plan = request("plan", "ready", "support.plan");
const start: Rule = {
  ...reset,
  intent: { ...reset.intent, payload: { subject: expr.event("subject") } },
};
const rules: Rule[] = [
  start,
  plan,
  request("perform", "planned", "live.apply"),
  {
    id: "after",
    when: "step",
    requests: ["support.plan", "support.summarize"],
    intent: {
      kind: "match",
      branches: [
        { guard: expr.event("terminal"), intent: request("report", "step", "support.summarize").intent },
        { intent: plan.intent },
      ],
    },
  },
  {
    id: "return",
    when: "summary",
    emits: [result.name],
    ports: { [result.name]: result.schema },
    intent: { kind: "emit", port: result.name, payload: { answer: expr.event("answer") } },
  },
];

const playerReducers: Reducer[] = [
  { id: "baseline", when: "ready", patch: { epoch: "epoch" }, compute: { valid: expr.lit(true) } },
  {
    id: "advance",
    when: "step",
    patch: { valid: "terminal" },
    compute: { turns: expr.add(expr.state("turns"), expr.lit(1)) },
  },
];

interface Options {
  kind?: "exercise" | "episode";
  mode?: "interactive";
  hasState?: boolean;
  limit?: number;
  turns?: number;
  hasTwoServices?: boolean;
  shouldReplan?: boolean;
}

function turnsTrial(options: Options = {}): ReturnType<typeof episode> {
  const reducers: Reducer[] = [];
  const workRules = workFor(options, reducers);
  return participantTrial(options, workRules, reducers);
}
function workFor(options: Options, reducers: Reducer[]): Rule[] {
  let workRules = rules;
  let planning: Rule[] = [
    request("refine", "planned", "support.refine"),
    request("perform", "refined", "live.apply"),
  ];
  if (options.shouldReplan === true) {
    reducers.push({
      id: "countPlans",
      when: "planned",
      patch: {},
      compute: { plans: expr.add(expr.state("plans"), expr.lit(1)) },
    });
    planning = [
      {
        id: "decide",
        when: "planned",
        requests: ["support.plan", "live.apply"],
        intent: {
          kind: "match",
          branches: [
            { guard: expr.eq(expr.state("plans"), expr.lit(1)), intent: plan.intent },
            { intent: request("perform", "planned", "live.apply").intent },
          ],
        },
      },
    ];
  }
  if (options.hasTwoServices === true || options.shouldReplan === true) {
    workRules = [
      start,
      plan,
      ...planning,
      {
        ...request("repeat", "step", "support.plan"),
        emits: [result.name],
        ports: { [result.name]: result.schema },
        intent: {
          kind: "match",
          branches: [
            {
              guard: expr.event("terminal"),
              intent: { kind: "emit", port: result.name, payload: { answer: expr.lit(true) } },
            },
            { intent: plan.intent },
          ],
        },
      },
    ];
  }
  return workRules;
}
function participantTrial(
  options: Options,
  workRules: Rule[],
  reducers: Reducer[],
): ReturnType<typeof episode> {
  const { mode, limit, hasState, turns = 2 } = options;
  const participant = {
    name: "player",
    rules: workRules,
    initial: {
      epoch: "participant",
      turns: 10,
      valid: false,
      ...(options.shouldReplan === true && { plans: 0 }),
    },
    reducers,
    ...(limit !== undefined && { limit }),
  };
  if (hasState === true) {
    reducers.push(...playerReducers);
  }
  let work: typeof participant | typeof workRules = workRules;
  if (hasState === true || options.shouldReplan === true || limit !== undefined) {
    work = participant;
  }
  return authored(options.kind ?? "episode", "play", {
    ...(mode && { mode }),
    participant: work,
    input,
    result,
    replaces,
    world,
    services: [assistant],
    labels,
    limits: { turns, duration: "1m" },
  });
}

export { turnsTrial };
