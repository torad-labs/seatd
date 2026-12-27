import { expr } from "@seatd/program/expr";
import {
  type ControllerIntent,
  type Expr,
  type Fields,
  type Port,
  port,
  type Reducer,
  type Shape,
} from "@seatd/program/program";
import { bindRule, type Rule } from "./binding.ts";
import { activeBindings, budget, cleanup, type Common, expansion, type Limits } from "./exercise.ts";
import { project } from "./grading.ts";

interface EpisodeConfig extends Common {
  readonly limits: Limits;
  readonly mode?: "interactive" | "native";
  readonly rules?: readonly (Rule | Reducer)[];
  readonly input?: Port;
  readonly result?: Port;
  readonly initial?: Fields;
}

type Operation = NonNullable<Common["world"]["operations"][string]>;

function outcome(operation: Operation): Port {
  const key = operation.success ?? Object.keys(operation.outcomes)[0];
  if (!key || !operation.outcomes[key]) {
    throw new Error("World operation requires a declared success outcome");
  }
  return port(key, operation.outcomes[key]);
}

function fence(shape: Shape): void {
  if (shape.epoch !== "string" || shape.observationVersion !== "string") {
    throw new Error("Interactive world requires epoch and observationVersion");
  }
}

function guard(rule: Rule, condition: Expr, failure: Port, reason: string): Rule {
  const branches = rule.intent.kind === "match" ? rule.intent.branches : [{ intent: rule.intent }];
  return {
    ...rule,
    emits: [...new Set([...(rule.emits ?? []), failure.name])],
    ports: { ...rule.ports, [failure.name]: failure.schema },
    intent: {
      kind: "match",
      branches: [
        {
          guard: expr.not(condition),
          intent: { kind: "emit", port: failure.name, payload: { reason: expr.lit(reason) } },
        },
        ...branches,
      ],
    },
  };
}

function onFailure(name: string, event: string, incomplete: Port): Rule {
  return {
    id: `${name}.failed.${event}`,
    when: event,
    emits: [incomplete.name],
    ports: { [incomplete.name]: incomplete.schema },
    intent: { kind: "emit", port: incomplete.name, payload: { reason: expr.lit(event) } },
  };
}

function request(name: string, when: Port, owner: string, key: string, shape: Shape): Rule {
  const action = `${owner}.${key}`;
  return {
    id: `${name}.request.${when.name}`,
    when: when.name,
    requests: [action],
    intent: { kind: "request", action, cap: owner, reads: {}, payload: project(shape) },
  };
}

function countStep(intent: ControllerIntent, action: string): boolean {
  if (intent.kind === "request") {
    return action === intent.action;
  }
  if (intent.kind === "match") {
    return intent.branches.some((branch) => countStep(branch.intent, action));
  }
  if (intent.kind === "choose") {
    const exits = "options" in intent ? Object.values(intent.options) : [intent.yes, intent.no];
    return exits.some((exit) => countStep(exit, action));
  }
  return false;
}

function interactive(name: string, config: EpisodeConfig, ports: {
  readonly input: Port;
  readonly result: Port;
  readonly incomplete: Port;
  readonly reset: Operation;
  readonly apply: Operation;
  readonly allowed: ReadonlyMap<string, string>;
  readonly rules: Rule[];
  readonly reducers: Reducer[];
}) {
  const { world, limits } = config;
  const { input, result, incomplete, reset, apply, rules, reducers } = ports;
  const ready = outcome(reset);
  const advanced = outcome(apply);
  if (advanced.schema.terminal !== "boolean") {
    throw new Error("An applied step must report natural termination");
  }
  fence(ready.schema);
  fence(apply.input);
  fence(advanced.schema);
  const epoch = `${name}.epoch`;
  const revision = `${name}.revision`;
  const turns = `${name}.turns`;
  const starting = rules.find((rule) => rule.when === input.name);
  if (starting && !(starting.intent.kind === "request" && starting.intent.action === `${world.id}.reset`)) {
    throw new Error("An interactive episode must start with a trusted reset");
  }
  if (!starting) {
    rules.push(request(name, input, world.id, "reset", reset.input));
  }
  if (!config.rules?.length) {
    rules.push(request(name, ready, world.id, "apply", apply.input));
    const next = request(name, advanced, world.id, "apply", apply.input);
    rules.push({
      ...next,
      emits: [result.name],
      ports: { [result.name]: result.schema },
      intent: {
        kind: "match",
        branches: [
          {
            guard: expr.eq(expr.event("terminal"), expr.lit(true)),
            intent: { kind: "emit", port: result.name, payload: project(result.schema) },
          },
          { intent: { kind: "request", action: `${world.id}.apply`, cap: world.id, reads: {}, payload: project(apply.input) } },
        ],
      },
    });
  }
  const fresh = expr.and(
    expr.gt(expr.len(expr.event("epoch")), expr.lit(0)),
    expr.gt(expr.len(expr.event("observationVersion")), expr.lit(0)),
  );
  const stepValid = expr.and(fresh, expr.eq(expr.state(epoch), expr.event("epoch")));
  const loop = `${name}.observe`;
  const repeats = rules.some((rule) => rule.emits?.includes(ready.name));
  const actions = rules.map((rule) => {
    if (rule.when !== input.name && countStep(rule.intent, `${world.id}.reset`)) {
      throw new Error("Reset must open a fresh episode");
    }
    if (rule.when === ready.name) {
      return guard(rule, fresh, incomplete, "Unverified reset");
    }
    if (rule.when === advanced.name) {
      const within = expr.or(
        expr.eq(expr.event("terminal"), expr.lit(true)),
        expr.lt(expr.state(turns), expr.lit(limits.turns)),
      );
      const bounded = guard(rule, within, incomplete, "truncated");
      return guard(bounded, stepValid, incomplete, "Stale world epoch");
    }
    if (countStep(rule.intent, `${world.id}.apply`)) {
      const current = expr.and(stepValid, expr.eq(expr.state(revision), expr.event("observationVersion")));
      return guard(rule, current, incomplete, "Stale observation");
    }
    return rule;
  });
  if (repeats) {
    const choose = rules.find((rule) => rule.when === ready.name);
    if (!choose) {
      throw new Error("Missing observation handler");
    }
    const current = expr.and(stepValid, expr.eq(expr.state(revision), expr.event("observationVersion")));
    actions.push(guard({ ...choose, id: loop, when: loop }, current, incomplete, "Stale observation"));
  }
  reducers.push(
    {
      id: `${name}.baseline`,
      when: ready.name,
      patch: { [epoch]: "epoch", [revision]: "observationVersion" },
      compute: { [turns]: expr.lit(0) },
    },
    {
      id: `${name}.advance`,
      when: advanced.name,
      patch: { [revision]: "observationVersion" },
      compute: { [turns]: expr.add(expr.state(turns), expr.lit(1)) },
    },
  );
  const fenced = actions.map((rule) => {
    const scoped = bindRule(rule, {
      allowed: ports.allowed,
      locals: new Map([[ready.name, loop]]),
      routes: [],
      sealed: new Set(),
      fence: {
        action: `${world.id}.apply`,
        epoch: expr.state(epoch),
        observationVersion: expr.state(revision),
      },
    });
    return { ...scoped, when: rule.when };
  });
  return { actions: fenced, initial: { [epoch]: "", [revision]: "", [turns]: 0 } };
}

function episode(name: string, config: EpisodeConfig) {
  const { world, labels, rules = [], mode = "interactive" } = config;
  const start = mode === "native" ? world.operations.episode : world.operations.reset;
  if (!start || (mode === "native" && rules.length > 0)) {
    throw new Error("Expected an available world mode and no custom rules for a native episode");
  }
  const input = config.input ?? port("Opened", start.input);
  const result = mode === "native" ? outcome(start) : config.result ?? port("Closed", labels.examiner.operations.grade?.input);
  const { gradingRules, sealed, allowed, ...trial } = expansion(name, config, { input, result, production: [] });
  const open: Rule = {
    id: `${name}.start`,
    when: trial.open.name,
    emits: [input.name],
    ports: { [input.name]: input.schema },
    intent: { kind: "emit", port: input.name, payload: project(input.schema), onExit: cleanup(world, input) },
  };
  const reducers: Reducer[] = [];
  const controls: Rule[] = [];
  for (const rule of rules) {
    if (sealed.has(rule.when)) {
      throw new Error(`Sealed episode event: ${rule.when}`);
    }
    if ("patch" in rule) {
      reducers.push(rule);
    } else {
      controls.push(bindRule(rule, { allowed, sealed, routes: [], locals: new Map() }));
    }
  }
  const operations = [start];
  let initial: Fields = {};
  let actions: Rule[];
  if (mode === "native") {
    actions = [request(name, input, world.id, "episode", start.input)];
  } else {
    const apply = world.operations.apply;
    if (!apply) {
      throw new Error("Interactive world must declare apply");
    }
    operations.push(apply);
    ({ actions, initial } = interactive(name, config, {
      input, result, incomplete: trial.incomplete, reset: start, apply, rules: controls, reducers, allowed,
    }));
  }
  const failures = operations.flatMap((operation) => Object.keys(operation.outcomes)
    .filter((event) => event !== outcome(operation).name && !actions.some((rule) => rule.when === event))
    .map((event) => onFailure(name, event, trial.incomplete)));
  const combined = [open, ...reducers, ...actions, ...failures, ...gradingRules];
  return {
    ...trial,
    caps: activeBindings(trial.caps, combined),
    ...budget(config.limits),
    initial: { ...config.initial, ...initial },
    rules: combined,
  };
}

export type { EpisodeConfig };
export { episode };
