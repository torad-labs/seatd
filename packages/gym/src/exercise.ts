import { compose, type Fragment, fragment } from "@seatd/program/fragments";
import {
  type Binding,
  type CleanupIntent,
  type ControllerIntent,
  type Port,
  port,
  type Reducer,
  type Shape,
  type Source,
} from "@seatd/program/program";
import { bindRule, type Handle, type Rule, type Scope, substitution } from "./binding.ts";
import { capture } from "./dialect.ts";
import { type GradingSuite, grading, project } from "./grading.ts";
import type { CaptureClass, CaptureSpec } from "./gym.types.ts";
import { isPositive, isPresent } from "./roles.ts";

interface Limits {
  readonly turns: number;
  readonly duration: string;
}

interface Common {
  readonly world: Handle;
  readonly builder?: Handle;
  readonly services?: readonly Handle[];
  readonly labels: GradingSuite;
  readonly capture?: CaptureSpec | readonly CaptureClass[];
}

interface ExerciseConfig<T = unknown> extends Common {
  readonly participant: readonly (Rule | Reducer)[] | Fragment | Source;
  readonly input: Port<T>;
  readonly result: Port;
  readonly replaces: Handle | readonly Handle[];
  readonly limits?: Limits;
}

const milliseconds = new Map([["ms", 1], ["s", 1000], ["m", 60_000], ["h", 3_600_000]]);

function budget(limits: Limits) {
  const match = /^([1-9]\d*)(ms|s|m|h)$/u.exec(limits.duration);
  const timeoutMs = Number(match?.[1]) * (milliseconds.get(match?.[2] ?? "") ?? 0);
  if (!isPositive(timeoutMs) || !isPositive(limits.turns)) {
    throw new Error("Expected positive turn and duration bounds");
  }
  return { timeoutMs, limit: limits.turns + 2 };
}

function bindings(config: Common, production: readonly Handle[]) {
  const { world, builder, services = [], labels } = config;
  const grants = [world, ...(builder ? [builder] : []), ...services];
  const allowed = new Map<string, string>();
  const reserved = new Set(production.map((binding) => binding.id));
  const caps: Binding[] = [];
  for (const grant of [...grants, labels.examiner]) {
    const { id, declaration, operations } = grant;
    if (reserved.has(id) || declaration.id !== id) {
      throw new Error(`Conflicting exercise binding: ${id}`);
    }
    reserved.add(id);
    if (grant !== labels.examiner) {
      for (const key of Object.keys(operations)) {
        allowed.set(`${id}.${key}`, id);
      }
    }
    caps.push({ id, declaration, operations, actions: {} });
  }
  return { allowed, caps };
}

function requested(intent: ControllerIntent, used: Set<string>): void {
  if (intent.kind === "request") {
    used.add(intent.action);
  } else if (intent.kind === "match") {
    for (const branch of intent.branches) {
      requested(branch.intent, used);
    }
  } else if (intent.kind === "choose") {
    const options = "options" in intent ? Object.values(intent.options) : [intent.yes, intent.no];
    for (const option of options) {
      requested(option, used);
    }
  } else if (intent.kind === "awakeable") {
    requested(intent.onExpire, used);
  }
}

/** Only ordinary requests have subscriptions. A cleanup is a finalizer, not another episode. */
function activeBindings(caps: readonly Binding[], rules: readonly (Rule | Reducer)[]): Binding[] {
  const used = new Set<string>();
  for (const rule of rules) {
    if ("intent" in rule) {
      requested(rule.intent, used);
    }
  }
  return caps.map((binding) => {
    const operations = Object.entries(binding.operations).filter(([key]) => used.has(`${binding.id}.${key}`));
    return { ...binding, operations: Object.fromEntries(operations) };
  });
}

function cleanup(world: Handle, input: Port): readonly CleanupIntent[] {
  const operation = world.operations.cleanup;
  if (!operation) {
    return [];
  }
  for (const field of Object.keys(operation.input)) {
    if (!Object.hasOwn(input.schema, field)) {
      throw new Error(`Missing cleanup identity: ${field}`);
    }
  }
  return [{ action: `${world.id}.cleanup`, cap: world.id, payload: project(operation.input) }];
}

function expansion<T>(name: string, config: Common, options: {
  readonly input: Port<T>;
  readonly result: Port;
  readonly production: readonly Handle[];
}) {
  const { input, result, production } = options;
  const open = port<T>(`${name}.open`, input.schema);
  const { allowed, caps } = bindings(config, production);
  const assessment = grading(name, open, result, config.labels);
  const { graded, incomplete, monitor } = assessment;
  const { verified, missing } = config.labels;
  const sealed = new Set([open.name, graded.name, incomplete.name, verified.name, missing.name, "program.started"]);
  const captureSpec = config.capture;
  const routes = substitution(production, config.world);
  return {
    open,
    graded,
    incomplete,
    caps,
    specs: [monitor],
    gradingRules: assessment.rules,
    routes,
    allowed,
    sealed,
    ...(captureSpec && { capture: "classes" in captureSpec ? captureSpec : capture(captureSpec) }),
  };
}

function participantSource(name: string, participant: ExerciseConfig["participant"]): Source {
  if ("source" in participant) {
    return participant.source;
  }
  if ("rules" in participant) {
    return participant;
  }
  const rules: Rule[] = [];
  const reducers: Reducer[] = [];
  for (const rule of participant) {
    if ("patch" in rule) {
      reducers.push(rule);
    } else {
      rules.push(rule);
    }
  }
  return { name, initial: {}, rules, reducers };
}

function scopedRules(source: Source, scope: Scope): (Rule | Reducer)[] {
  const rules = source.rules.map((rule: Rule) => {
    const ports: Record<string, Shape> = { ...rule.ports };
    for (const key of rule.emits ?? []) {
      const shape = source.emits?.[key];
      if (shape) {
        ports[key] = shape;
      }
    }
    return bindRule({ ...rule, ports }, scope);
  });
  const reducers = source.reducers.map((reducer) => {
    if (scope.sealed.has(reducer.when)) {
      throw new Error(`Participant cannot reduce sealed port: ${reducer.when}`);
    }
    return { ...reducer, when: scope.locals.get(reducer.when) ?? reducer.when };
  });
  return [...rules, ...reducers];
}

function exercise<T>(name: string, config: ExerciseConfig<T>) {
  const { result, input, replaces } = config;
  const production = "id" in replaces ? [replaces] : replaces;
  if (!isPresent(name) || production.length === 0 || input.name === result.name) {
    throw new Error("Expected a named exercise with distinct ports and production bindings");
  }
  const participant = participantSource(name, config.participant);
  if (!participant.rules.some((rule) => rule.when === input.name)) {
    throw new Error("Missing participant input subscription");
  }
  const scoped = compose(name, [fragment(name, { ...participant, caps: [] })]);
  const locals = new Map<string, string>([
    [input.name, `${name}.${input.name}`],
    [result.name, `${name}.${result.name}`],
  ]);
  for (const rule of participant.rules) {
    for (const key of [...(rule.emits ?? []), ...(rule.wakes ?? [])]) {
      locals.set(key, `${name}.${key}`);
    }
  }
  const target = port(`${name}.${result.name}`, result.schema);
  const { gradingRules, allowed, sealed, routes, ...trial } = expansion(name, config, {
    input,
    result: target,
    production,
  });
  const entry = `${name}.${input.name}`;
  const onExit = cleanup(config.world, input);
  const launch: Rule = {
    id: `${name}.enter`,
    when: trial.open.name,
    emits: [entry],
    ports: { [entry]: input.schema },
    intent: { kind: "emit", port: entry, payload: project(input.schema), ...(onExit.length > 0 && { onExit }) },
  };
  const bound = scopedRules(
    { ...scoped, ...(participant.emits && { emits: participant.emits }) },
    { locals, allowed, sealed, routes },
  );
  const rules = [launch, ...bound, ...gradingRules];
  return {
    ...trial,
    caps: activeBindings(trial.caps, rules),
    initial: scoped.initial,
    ...(config.limits && budget(config.limits)),
    rules,
  };
}

export type { Common, ExerciseConfig, GradingSuite, Limits };
export { activeBindings, budget, cleanup, exercise, expansion };
