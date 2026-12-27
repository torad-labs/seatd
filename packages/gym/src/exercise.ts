import { compose, type Fragment, fragment } from "@seatd/program/fragments";
import {
  type Binding,
  type CleanupIntent,
  type Fields,
  type Port,
  port,
  type Reducer,
  type Route,
  type Shape,
  type Source,
} from "@seatd/program/program";
import {
  activeBindings,
  bindRule,
  type Handle,
  type Rule,
  requested,
  type Scope,
  substitution,
} from "./binding.ts";
import { capture } from "./dialect.ts";
import { interactive } from "./episode-controls.ts";
import { type Inherited, inherited } from "./exercise-contract.ts";
import { type Assessment, type GradingSuite, grading, project } from "./grading.ts";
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

interface Budget {
  timeoutMs: number;
  limit: number;
}

interface Grants {
  allowed: Map<string, string>;
  caps: Binding[];
}

interface Trial<T = unknown> extends Pick<Assessment, "graded" | "incomplete"> {
  open: Port<T>;
  caps: Binding[];
  specs: Assessment["monitor"][];
  capture?: CaptureSpec;
}

interface Expansion<T> extends Trial<T>, Grants {
  gradingRules: Rule[];
  routes: Route[];
  sealed: Set<string>;
}

interface Exercise<T = unknown> extends Trial<T>, Inherited {
  initial: Fields;
  rules: (Rule | Reducer)[];
}

const SECOND = 1000;
const MINUTE = 60_000;
const HOUR = 3_600_000;
const milliseconds = new Map([
  ["ms", 1],
  ["s", SECOND],
  ["m", MINUTE],
  ["h", HOUR],
]);
const durationPattern = /^(?<amount>[1-9]\d*)(?<unit>ms|s|m|h)$/u;

function budget(limits: Limits, config?: Common, rules: readonly (Rule | Reducer)[] = []): Budget {
  const groups = durationPattern.exec(limits.duration)?.groups;
  const timeoutMs = Number(groups?.amount) * (milliseconds.get(groups?.unit ?? "") ?? 0);
  if (!(isPositive(timeoutMs) && isPositive(limits.turns))) {
    throw new Error("Expected positive turn and duration bounds");
  }
  // The engine charges requests, not turns. Allow each service call site
  // per turn, separately from reset, apply and the independent grade.
  const services = new Set(
    (config?.services ?? []).flatMap(({ id, operations }) =>
      Object.keys(operations).map((key) => `${id}.${key}`),
    ),
  );
  const calls = rules.filter((rule) => {
    if (!("intent" in rule)) {
      return false;
    }
    const actions = new Set<string>();
    requested(rule.intent, actions);
    return [...actions].some((action) => services.has(action));
  });
  return { timeoutMs, limit: limits.turns * (1 + calls.length) + 2 };
}

function bindings(config: Common, production: readonly Handle[]): Grants {
  const { world, builder, services = [], labels } = config;
  const grants = [world];
  if (builder) {
    grants.push(builder);
  }
  grants.push(...services);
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

function cleanup(world: Handle, input: Port): readonly CleanupIntent[] {
  const operations: Partial<typeof world.operations> = world.operations;
  const { cleanup: operation } = operations;
  if (operation === undefined) {
    return [];
  }
  for (const field of Object.keys(operation.input)) {
    if (!Object.hasOwn(input.schema, field)) {
      throw new Error(`Missing cleanup identity: ${field}`);
    }
  }
  return [{ action: `${world.id}.cleanup`, cap: world.id, payload: project(operation.input) }];
}

function expansion<T>(
  name: string,
  config: Common,
  options: {
    readonly input: Port<T>;
    readonly result: Port;
    readonly production: readonly Handle[];
  },
): Expansion<T> {
  const { input, result, production } = options;
  const open = port<T>(`${name}.open`, input.schema);
  const { allowed, caps } = bindings(config, production);
  const assessment = grading(name, open, result, config.labels);
  const { graded, incomplete, monitor } = assessment;
  const { verified, missing } = config.labels;
  const sealed = new Set([
    open.name,
    graded.name,
    incomplete.name,
    verified.name,
    missing.name,
    "program.started",
  ]);
  let captureSpec = config.capture;
  if (captureSpec && !("classes" in captureSpec)) {
    captureSpec = capture(captureSpec);
  }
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
    ...(captureSpec && { capture: captureSpec }),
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
    for (const key of [...(rule.emits ?? []), ...(rule.wakes ?? [])]) {
      const shape = source.emits?.[key] ?? source.awakeables?.[key];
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

function launchRule(name: string, world: Handle, input: Port, open: Port): Rule {
  const entry = `${name}.${input.name}`;
  const onExit = cleanup(world, input);
  return {
    id: `${name}.enter`,
    when: open.name,
    emits: [entry],
    ports: { [entry]: input.schema },
    intent: {
      kind: "emit",
      port: entry,
      payload: project(input.schema),
      ...(onExit.length > 0 && { onExit }),
    },
  };
}

function participantControls(
  name: string,
  config: ExerciseConfig,
  bound: (Rule | Reducer)[],
  ports: { allowed: Map<string, string>; incomplete: Port; target: Port },
): Pick<Exercise, "rules" | "initial"> {
  const { world, limits } = config;
  const { reset, apply } = world.operations;
  const actions = new Set<string>();
  const rules: Rule[] = [];
  const reducers: Reducer[] = [];
  for (const rule of bound) {
    if ("intent" in rule) {
      requested(rule.intent, actions);
      rules.push(rule);
    } else {
      reducers.push(rule);
    }
  }
  if (!(limits && apply && actions.has(`${world.id}.apply`))) {
    return { rules: bound, initial: {} };
  }
  if (!reset) {
    throw new Error("Interactive participant requires a trusted reset");
  }
  const fenced = interactive(
    name,
    { ...config, limits, rules },
    {
      input: port(`${name}.${config.input.name}`, config.input.schema),
      result: ports.target,
      incomplete: ports.incomplete,
      allowed: ports.allowed,
      reset,
      apply,
      rules,
      reducers,
    },
  );
  return { rules: [...reducers, ...fenced.actions], initial: fenced.initial };
}

function exercise<T>(name: string, config: ExerciseConfig<T>): Exercise<T> {
  const { result, input, replaces } = config;
  let production: readonly Handle[];
  if ("id" in replaces) {
    production = [replaces];
  } else {
    production = replaces;
  }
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
  const launch = launchRule(name, config.world, input, trial.open);
  const scope = { locals, allowed, sealed, routes, participantRoutes: participant.routes ?? [] };
  const bound = scopedRules(scoped, scope);
  const controls = participantControls(name, config, bound, {
    allowed,
    incomplete: trial.incomplete,
    target,
  });
  const rules = [launch, ...controls.rules, ...gradingRules];
  const caps = activeBindings(trial.caps, rules);
  const metadata = inherited(name, scoped, { scope, caps, production, world: config.world });
  const bounds = config.limits && budget(config.limits, config, bound);
  return {
    ...trial,
    ...metadata,
    specs: [...trial.specs, ...metadata.specs],
    caps,
    initial: { ...scoped.initial, ...controls.initial },
    ...(bounds && {
      limit: Math.min(metadata.limit ?? bounds.limit, bounds.limit),
      timeoutMs: Math.min(metadata.timeoutMs ?? bounds.timeoutMs, bounds.timeoutMs),
    }),
    rules,
  };
}

export type { Budget, Common, Exercise, ExerciseConfig, Limits };
export { budget, cleanup, exercise, expansion };
