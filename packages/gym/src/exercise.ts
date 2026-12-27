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
import { budget, type Common, type Limits } from "./exercise-budget.ts";
import {
  bindings,
  type Grants,
  type Inherited,
  inherited,
  participantRefusals,
} from "./exercise-contract.ts";
import { flow, reachable } from "./exercise-flow.ts";
import { type Assessment, grading, project } from "./grading.ts";
import type { CaptureSpec } from "./gym.types.ts";
import { isPresent } from "./roles.ts";

interface ExerciseConfig<T = unknown> extends Common {
  readonly participant: readonly (Rule | Reducer)[] | Fragment | Source;
  readonly input: Port<T>;
  readonly result: Port;
  readonly replaces: Handle | readonly Handle[];
  readonly limits?: Limits;
  readonly mode?: "interactive";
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

function reachableParticipant(
  bound: (Rule | Reducer)[],
  scope: Scope,
  caps: readonly Binding[],
  roots: string[],
): (Rule | Reducer)[] {
  if (!scope.refusals?.size) {
    return bound;
  }
  // A live sibling can also produce the denied outcome. Forward that
  // receipt to the same handler without aliasing an emit to a receipt.
  const bridges = new Map<string, Rule>();
  for (const { event, shape } of scope.refusals.values()) {
    const local = scope.locals.get(event);
    if (local !== undefined) {
      bridges.set(event, {
        id: `${local}.forward`,
        when: event,
        emits: [local],
        ports: { [local]: shape },
        intent: { kind: "emit", port: local, payload: project(shape) },
      });
    }
  }
  const candidates = [...bound, ...bridges.values()];
  const live = reachable(flow(caps, candidates), roots);
  return candidates.filter((rule) => live.has(rule.when));
}

function participantControls(
  name: string,
  config: ExerciseConfig,
  bound: (Rule | Reducer)[],
  ports: { allowed: Map<string, string>; incomplete: Port; target: Port; initial: Fields },
): Pick<Exercise, "rules" | "initial"> {
  const { world, limits } = config;
  if (config.mode !== "interactive") {
    return { rules: bound, initial: {} };
  }
  const operations = new Map(Object.entries(world.operations));
  const apply = operations.get("apply");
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
  if (limits === undefined || apply === undefined || !actions.has(`${world.id}.apply`)) {
    throw new Error("Interactive participants require limits and a world apply action");
  }
  const reset = operations.get("reset");
  if (reset === undefined) {
    throw new Error("Interactive participant requires a trusted reset");
  }
  const fenced = interactive(
    name,
    { ...config, limits, rules, initial: ports.initial },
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
  const options = { input, result: target, production };
  const { gradingRules, allowed, sealed, routes, ...trial } = expansion(name, config, options);
  const launch = launchRule(name, config.world, input, trial.open);
  const refusals = participantRefusals(participant, production, result.name);
  const refusalEvents = new Set([...refusals.values()].map(({ event }) => event));
  for (const event of refusalEvents) {
    if (sealed.has(event) || locals.has(event) || locals.has(`refusal.${event}`)) {
      throw new Error(`Invalid refusal event: ${event}`);
    }
    locals.set(event, `${name}.refusal.${event}`);
  }
  const scope = { locals, allowed, sealed, routes, refusals, participantRoutes: participant.routes ?? [] };
  const roots = [
    `${name}.${input.name}`,
    ...(scoped.scopes ?? []).flatMap(({ events }) => events.map((event) => locals.get(event) ?? event)),
  ];
  const bound = reachableParticipant(scopedRules(scoped, scope), scope, trial.caps, roots);
  const controls = participantControls(name, config, bound, {
    allowed,
    incomplete: trial.incomplete,
    initial: scoped.initial,
    target,
  });
  const rules = [launch, ...controls.rules, ...gradingRules];
  const caps = activeBindings(trial.caps, rules);
  const metadata = inherited(name, scoped, {
    scope,
    caps,
    production,
    world: config.world,
    ...(refusals.size > 0 && { live: new Set(bound.map((rule) => rule.when)) }),
  });
  const bounds = config.limits && budget(config.limits, config, rules, config.mode === "interactive");
  if (
    config.mode === "interactive" &&
    bounds &&
    metadata.limit !== undefined &&
    metadata.limit < bounds.limit
  ) {
    throw new Error(`Participant limit cannot complete ${bounds.limit} episode requests including grade`);
  }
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

export type { Exercise, ExerciseConfig };
export { cleanup, exercise, expansion };
