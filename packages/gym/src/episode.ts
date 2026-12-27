import { type Fields, type Port, port, type Reducer } from "@seatd/program/program";
import { activeBindings, bindRule, outcome, type Rule } from "./binding.ts";
import { interactive } from "./episode-controls.ts";
import { type Operation, onFailure, request, type WorldEpisode } from "./episode-rules.ts";
import { cleanup, type Exercise, type ExerciseConfig, exercise, expansion } from "./exercise.ts";
import { type Budget, budget, type Limits } from "./exercise-budget.ts";
import { project } from "./grading.ts";

interface ParticipantEpisode extends ExerciseConfig {
  readonly limits: Limits;
  readonly rules?: never;
}

type EpisodeConfig = WorldEpisode | ParticipantEpisode;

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

function participantEpisode(name: string, config: ParticipantEpisode): Exercise & Budget {
  const { operations } = config.world;
  // Ordinary wrapped tasks can have an action named apply. A world
  // exposing both halves of the interaction protocol owns a reset fence.
  if (Object.hasOwn(operations, "reset") && Object.hasOwn(operations, "apply")) {
    return { ...budget(config.limits), ...exercise(name, { ...config, mode: "interactive" }) };
  }
  return { ...budget(config.limits), ...exercise(name, config) };
}

function episode(name: string, config: EpisodeConfig): Exercise & Budget {
  const isNative = config.mode === "native";
  if ("participant" in config) {
    if (config.rules !== undefined || isNative) {
      throw new Error("An episode has one participant and cannot supply a second controller or native mode");
    }
    return participantEpisode(name, config);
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
    ...budget(config.limits, config, combined, { isInteractive: mode === "interactive" }),
    initial: { ...config.initial, ...initial },
    rules: combined,
  };
}

export type { EpisodeConfig };
export { episode };
