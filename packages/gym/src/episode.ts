import { expr } from "@seatd/program/expr";
import { type Fields, type Port, port, type Reducer } from "@seatd/program/program";
import { activeBindings, bindRule, type Rule } from "./binding.ts";
import {
  countStep,
  fence,
  guard,
  type Operation,
  onFailure,
  outcome,
  request,
  terminalFence,
} from "./episode-rules.ts";
import {
  type Budget,
  budget,
  type Common,
  cleanup,
  type Exercise,
  type ExerciseConfig,
  exercise,
  expansion,
  type Limits,
} from "./exercise.ts";
import { project } from "./grading.ts";

interface WorldEpisode extends Common {
  readonly limits: Limits;
  readonly mode?: "interactive" | "native";
  readonly rules?: readonly (Rule | Reducer)[];
  readonly input?: Port;
  readonly result?: Port;
  readonly initial?: Fields;
}

interface ParticipantEpisode extends ExerciseConfig {
  readonly limits: Limits;
  readonly mode?: never;
  readonly rules?: never;
}

type EpisodeConfig = WorldEpisode | ParticipantEpisode;

interface EpisodePorts {
  readonly input: Port;
  readonly result: Port;
  readonly incomplete: Port;
  readonly reset: Operation;
  readonly apply: Operation;
  readonly allowed: ReadonlyMap<string, string>;
  readonly rules: Rule[];
  readonly reducers: Reducer[];
}

interface EpisodeState {
  epoch: string;
  revision: string;
  turns: string;
  valid: string;
  ended: string;
  ready: Port;
  advanced: Port;
}

interface Controls {
  actions: Rule[];
  initial: Fields;
}

function defaultRules(name: string, config: WorldEpisode, ports: EpisodePorts, state: EpisodeState): void {
  const { world } = config;
  const { input, result, reset, apply, rules } = ports;
  const { ready, advanced } = state;
  const starting = rules.find((rule) => rule.when === input.name);
  if (starting && !(starting.intent.kind === "request" && starting.intent.action === `${world.id}.reset`)) {
    throw new Error("An interactive episode must start with a trusted reset");
  }
  if (!starting) {
    rules.push(request(name, input, world.id, { key: "reset", shape: reset.input }));
  }
  if ((config.rules?.length ?? 0) === 0) {
    rules.push(request(name, ready, world.id, { key: "apply", shape: apply.input }));
    const next = request(name, advanced, world.id, { key: "apply", shape: apply.input });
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
          { intent: next.intent },
        ],
      },
    });
  }
}

function guardedActions(
  name: string,
  config: WorldEpisode,
  ports: EpisodePorts,
  state: EpisodeState,
): Rule[] {
  const { world, limits } = config;
  const { input, incomplete, rules } = ports;
  const { epoch, turns, revision, ready, advanced, valid, ended } = state;
  const fresh = expr.and(
    expr.gt(expr.len(expr.event("epoch")), expr.lit(0)),
    expr.gt(expr.len(expr.event("observationVersion")), expr.lit(0)),
  );
  const stepValid = expr.and(fresh, expr.eq(expr.state(epoch), expr.event("epoch")));
  const loop = `${name}.observe`;
  const repeats = rules.some((rule) => rule.emits?.includes(ready.name));
  const remaining = expr.lt(expr.state(turns), expr.lit(limits.turns));
  const current = expr.and(
    stepValid,
    expr.eq(expr.state(revision), expr.event("observationVersion")),
    expr.not(expr.state(ended)),
    remaining,
  );
  const actions = rules.map((rule) => {
    const resets = countStep(rule.intent, `${world.id}.reset`);
    const applies = countStep(rule.intent, `${world.id}.apply`);
    if (rule.when === input.name) {
      return guard(rule, expr.eq(expr.state(epoch), expr.lit("")), incomplete, "Repeated reset");
    }
    if (resets) {
      throw new Error("Reset must open a fresh episode");
    }
    if (rule.when === ready.name) {
      const reset = guard(rule, expr.and(fresh, expr.state(valid)), incomplete, "Unverified reset");
      return guard(
        reset,
        expr.eq(expr.event("goalAlreadyMet"), expr.lit(false)),
        incomplete,
        "Ineligible baseline",
      );
    }
    if (rule.when === advanced.name) {
      const within = expr.or(
        remaining,
        expr.and(
          expr.eq(expr.event("terminal"), expr.lit(true)),
          expr.lte(expr.state(turns), expr.lit(limits.turns)),
        ),
      );
      let step = rule;
      if (applies) {
        step = terminalFence(rule, `${world.id}.apply`, incomplete);
      }
      const bounded = guard(step, within, incomplete, "truncated");
      return guard(bounded, expr.and(stepValid, expr.state(valid)), incomplete, "Stale observation");
    }
    if (applies) {
      return guard(rule, current, incomplete, "Stale observation");
    }
    return rule;
  });
  if (repeats) {
    const choose = rules.find((rule) => rule.when === ready.name);
    if (!choose) {
      throw new Error("Missing observation handler");
    }
    actions.push(guard({ ...choose, id: loop, when: loop }, current, incomplete, "Stale observation"));
  }
  return actions;
}

function interactive(name: string, config: WorldEpisode, ports: EpisodePorts): Controls {
  const { world } = config;
  const { reset, apply, reducers } = ports;
  const ready = outcome(reset);
  const advanced = outcome(apply);
  if (advanced.schema.terminal !== "boolean") {
    throw new Error("An applied step must report natural termination");
  }
  if (ready.schema.goalAlreadyMet !== "boolean") {
    throw new Error("Reset must attest goalAlreadyMet");
  }
  fence(ready.schema);
  fence(apply.input);
  fence(advanced.schema);
  const epoch = `${name}.epoch`;
  const revision = `${name}.revision`;
  const turns = `${name}.turns`;
  const valid = `${name}.valid`;
  const ended = `${name}.ended`;
  const state: EpisodeState = { epoch, revision, turns, ready, advanced, valid, ended };
  const initial = { [epoch]: "", [revision]: "", [turns]: 0, [valid]: false, [ended]: false };
  for (const reducer of reducers) {
    if (Object.keys({ ...reducer.patch, ...reducer.compute }).some((key) => Object.hasOwn(initial, key))) {
      throw new Error("Episode fence state belongs to the world");
    }
  }
  defaultRules(name, config, ports, state);
  const actions = guardedActions(name, config, ports, state);
  const loop = `${name}.observe`;
  reducers.push(
    {
      id: `${name}.baseline`,
      when: ready.name,
      patch: { [epoch]: "epoch", [revision]: "observationVersion" },
      compute: { [valid]: expr.eq(expr.state(epoch), expr.lit("")) },
    },
    {
      id: `${name}.advance`,
      when: advanced.name,
      patch: { [revision]: "observationVersion", [ended]: "terminal" },
      // Computed fields read the pre-patch snapshot; controllers see the new revision.
      compute: {
        [valid]: expr.and(
          expr.not(expr.state(ended)),
          expr.neq(expr.state(revision), expr.event("observationVersion")),
        ),
        [turns]: expr.add(expr.state(turns), expr.lit(1)),
      },
    },
  );
  const fenced = actions.map((rule) => {
    const scoped = bindRule(rule, {
      allowed: ports.allowed,
      locals: new Map([[ready.name, loop]]),
      routes: [],
      sealed: new Set(),
      fence: {
        advanced: advanced.name,
        action: `${world.id}.apply`,
        epoch: expr.state(epoch),
        observationVersion: expr.state(revision),
      },
    });
    return { ...scoped, when: rule.when };
  });
  return { actions: fenced, initial };
}

function selectMode(config: WorldEpisode): { start: Operation; input: Port; result: Port } {
  const { world, labels, mode = "interactive", rules = [] } = config;
  const operations = new Map(Object.entries(world.operations));
  let start = operations.get("reset");
  if (mode === "native") {
    start = operations.get("episode");
  }
  if (start === undefined || (mode === "native" && rules.length > 0)) {
    throw new Error("Expected an available world mode and no custom rules for a native episode");
  }
  const input = config.input ?? port("Opened", start.input);
  if (mode === "native") {
    return { start, input, result: outcome(start) };
  }
  const grades = new Map(Object.entries(labels.examiner.operations));
  const result = config.result ?? port("Closed", grades.get("grade")?.input);
  return { start, input, result };
}

function controlsFor(
  rules: NonNullable<EpisodeConfig["rules"]>,
  sealed: Set<string>,
  allowed: Map<string, string>,
): { reducers: Reducer[]; controls: Rule[] } {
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
  return { reducers, controls };
}

function episode(name: string, config: EpisodeConfig): Exercise & Budget {
  if ("participant" in config) {
    if (config.rules !== undefined || config.mode !== undefined) {
      throw new Error("An episode has one participant, not a second native or interactive controller");
    }
    return { ...budget(config.limits), ...exercise(name, config) };
  }
  const { world, rules = [], mode = "interactive" } = config;
  const { start, input, result } = selectMode(config);
  const { gradingRules, sealed, allowed, ...trial } = expansion(name, config, {
    input,
    result,
    production: [],
  });
  const open: Rule = {
    id: `${name}.start`,
    when: trial.open.name,
    emits: [input.name],
    ports: { [input.name]: input.schema },
    intent: { kind: "emit", port: input.name, payload: project(input.schema), onExit: cleanup(world, input) },
  };
  const { reducers, controls } = controlsFor(rules, sealed, allowed);
  const operations = [start];
  let initial: Fields = {};
  let actions: Rule[];
  if (mode === "native") {
    actions = [request(name, input, world.id, { key: "episode", shape: start.input })];
  } else {
    const apply = new Map(Object.entries(world.operations)).get("apply");
    if (apply === undefined) {
      throw new Error("Interactive world must declare apply");
    }
    operations.push(apply);
    ({ actions, initial } = interactive(name, config, {
      input,
      result,
      incomplete: trial.incomplete,
      reset: start,
      apply,
      rules: controls,
      reducers,
      allowed,
    }));
  }
  const failures = operations.flatMap((operation) =>
    Object.keys(operation.outcomes)
      .filter((event) => event !== outcome(operation).name && !actions.some((rule) => rule.when === event))
      .map((event) => onFailure(name, event, trial.incomplete)),
  );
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
