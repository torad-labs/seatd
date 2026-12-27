import { checkCompletion } from "./completion.policy.ts";
import { isStateValue } from "./expr.policy.ts";
import { compareKey } from "./field-schema.policy.ts";
import { validateMonitors } from "./monitor.policy.ts";
import type {
  Capability,
  ClusterSpec,
  Contract,
  Controller,
  Exit,
  Reducer,
  ScopeSpec,
  Shape,
  Source,
  SpecMonitor,
} from "./program.types.ts";
import {
  checkChoiceContext,
  checkReads,
  maximum,
  name,
  possibleFromIntent,
  record,
  validatePatch,
} from "./program-checks.policy.ts";
import { acknowledgement, destinations } from "./proof-events.policy.ts";
import {
  checkEmitAcyclicity,
  collectActions,
  seedQueue,
  validateClusters,
  validateScopes,
} from "./scopes.policy.ts";
import { vocabulary } from "./vocabulary.policy.ts";

function bind<T extends { id: string; when: string }>(
  rules: readonly T[],
  ids: Set<string>,
  options: { events: Map<string, Shape> },
): Map<string, T> {
  if (!Array.isArray(rules) || rules.length > maximum) {
    throw new Error("Expected bounded rules");
  }
  const rows = new Map<string, T>();
  for (const rule of rules) {
    name(rule.id);
    if (ids.has(rule.id) || rows.has(rule.when) || !options.events.has(rule.when)) {
      throw new Error(`${rule.id} → ${rule.when}: duplicate or undeclared rule`);
    }
    ids.add(rule.id);
    rows.set(rule.when, rule);
  }
  return rows;
}

interface Indexes {
  readonly source: Source;
  readonly actions: ReadonlySet<string>;
  readonly interests: Readonly<Record<string, string>>;
  readonly controllers: Readonly<Record<string, Controller>>;
  readonly reducers: Readonly<Record<string, Reducer>>;
  readonly specs: readonly SpecMonitor[];
}

function enqueueDestinations(
  exits: readonly Exit[],
  spec: Contract,
  options: { readonly depth: number; readonly queue: { event: string; depth: number }[] },
): void {
  for (const next of destinations(exits, spec)) {
    const isMicrostep = exits.some((exit) => exit.kind === "emit" && exit.port === next);
    if (isMicrostep || options.depth < spec.limit) {
      let nextDepth = options.depth + 1;
      if (isMicrostep) {
        nextDepth = options.depth;
      }
      options.queue.push({ event: next, depth: nextDepth });
    }
  }
}

function progress(
  index: Omit<Indexes, "actions" | "specs">,
  spec: Contract,
  scopes: readonly ScopeSpec[],
): ReadonlySet<string> {
  const actions = new Set<string>();
  const queue = seedQueue(scopes);
  const reached = new Map<string, number>();
  const pendingProofs = new Set([spec.proof, ...(spec.proofAlternatives ?? [])]);
  for (const { event, depth } of queue) {
    if (depth < (reached.get(event) ?? Number.POSITIVE_INFINITY)) {
      reached.set(event, depth);
      const rule = index.controllers[event];
      if (!rule) {
        throw new Error(`Missing resolution for ${event}`);
      }
      const exits = possibleFromIntent(rule.intent, index.reducers[event], rule.id);
      collectActions(exits, actions);
      if (
        exits.some(
          (exit) =>
            exit.kind === "stop" && (exit.disposition === "success" || exit.disposition === "graduated"),
        )
      ) {
        pendingProofs.delete(event);
      }
      enqueueDestinations(exits, spec, { depth, queue });
    }
  }
  if (pendingProofs.size > 0) {
    throw new Error(
      `${index.source.name} → program.started: proof unreachable within budget: ${[...pendingProofs].join(", ")}`,
    );
  }
  for (const event of Object.keys(index.controllers)) {
    if (!reached.has(event)) {
      throw new Error(`${event}: unreachable subscription`);
    }
  }
  return actions;
}

function addExitProduced(
  exit: Exit,
  outcomesByAction: ReadonlyMap<string, readonly string[]>,
  produced: Set<string>,
): void {
  if (exit.kind === "request" && exit.reply) {
    produced.add(exit.reply.wake.port);
    addExitProduced(exit.reply.wake.onExpire, outcomesByAction, produced);
  }
  if (exit.kind === "emit" || exit.kind === "awakeable") {
    produced.add(exit.port);
  } else if (exit.kind === "attach") {
    for (const outcome of outcomesByAction.get(exit.port) ?? [exit.port]) {
      produced.add(outcome);
    }
  }
}

function collectProducedEvents(
  actions: ReadonlySet<string>,
  controllers: Readonly<Record<string, Controller>>,
  options: {
    readonly reducers: Readonly<Record<string, Reducer>>;
    readonly outcomesByAction: ReadonlyMap<string, readonly string[]>;
  },
): Set<string> {
  const produced = new Set<string>(["program.started"]);
  for (const action of actions) {
    for (const outcome of options.outcomesByAction.get(action) ?? []) {
      produced.add(outcome);
    }
  }
  for (const [event, rule] of Object.entries(controllers)) {
    for (const exit of possibleFromIntent(rule.intent, options.reducers[event], rule.id)) {
      addExitProduced(exit, options.outcomesByAction, produced);
    }
  }
  return produced;
}

function replyEvents(
  source: Source,
  spec: Contract,
  tables: { controls: ReadonlyMap<string, Controller>; patches: ReadonlyMap<string, Reducer> },
): Set<string> {
  const { controls, patches } = tables;
  const acknowledgements = new Set<string>();
  for (const rule of controls.values()) {
    for (const exit of possibleFromIntent(rule.intent, patches.get(rule.when), rule.id)) {
      if (exit.kind === "request" && exit.reply) {
        const expected = acknowledgement(source, spec, exit);
        if (exit.reply.accepted !== expected) {
          throw new Error(`${rule.id}: changed acknowledgement outcome`);
        }
        if (!rule.wakes?.includes(exit.reply.wake.port)) {
          throw new Error(`${rule.id}: undeclared reply port`);
        }
        acknowledgements.add(exit.reply.accepted);
      }
    }
  }
  return acknowledgements;
}

function buildTables(
  source: Source,
  spec: Contract,
  events: Map<string, Shape>,
): {
  readonly controllers: Record<string, Controller>;
  readonly interests: Record<string, string>;
  readonly reducers: Record<string, Reducer>;
} {
  const ids = new Set<string>();
  const controls = bind(source.rules, ids, { events });
  const patches = bind(source.reducers, ids, { events });
  const acknowledgements = replyEvents(source, spec, { controls, patches });
  const controllers: Record<string, Controller> = {};
  const interests: Record<string, string> = {};
  const reducers: Record<string, Reducer> = {};
  const resolved = [...events.keys()].filter(
    (event) => controls.has(event) || !acknowledgements.has(event) || patches.has(event),
  );
  for (const event of resolved.toSorted(compareKey)) {
    const rule = controls.get(event);
    const fields = events.get(event);
    if (!(rule && fields)) {
      throw new Error(`${source.name} → ${event}: missing resolution`);
    }
    for (const key of rule.reads ?? []) {
      if (!Object.hasOwn(source.initial, key)) {
        throw new Error(`${rule.id}: undeclared or sealed state read ${key}`);
      }
    }
    const reducer = patches.get(event);
    validatePatch(reducer, source.initial, { fields, id: rule.id });
    checkChoiceContext(rule.intent, source.initial, rule.id);
    for (const exit of possibleFromIntent(rule.intent, reducer, rule.id)) {
      checkReads(exit, source.initial, { spec, when: rule.when });
    }
    if (reducer) {
      reducers[event] = reducer;
    }
    controllers[event] = rule;
    interests[event] = spec.scope;
  }
  return { controllers, interests, reducers };
}

function indexProgram(
  source: Source,
  spec: Contract,
  options?: {
    readonly extraSpecs?: readonly SpecMonitor[];
    readonly extraScopes?: readonly ScopeSpec[];
    readonly extraClusters?: readonly ClusterSpec[];
    readonly extraCaps?: readonly Capability[];
  },
): Indexes {
  name(source.name);
  const events = vocabulary(spec, source.schemas);
  record(source.initial);
  for (const value of Object.values(source.initial)) {
    if (!isStateValue(value)) {
      throw new Error("Expected bounded JSON initial state");
    }
  }
  const { controllers, interests, reducers } = buildTables(source, spec, events);
  checkEmitAcyclicity(
    controllers,
    (rule, reducer) => possibleFromIntent(rule.intent, reducer, rule.id),
    reducers,
  );
  const allScopes = validateScopes(
    [...(source.scopes ?? []), ...(options?.extraScopes ?? [])],
    new Set(events.keys()),
  );
  const clusters = options?.extraClusters ?? source.clusters;
  const caps = options?.extraCaps ?? source.caps;
  validateClusters(clusters, caps);
  const canonical: Source = {
    name: source.name,
    initial: source.initial,
    rules: Object.values(controllers),
    reducers: Object.values(reducers),
    ...(source.endpoint && { endpoint: source.endpoint }),
    ...(source.caps && { caps: source.caps }),
    ...(source.clusters && { clusters: source.clusters }),
    ...(source.specs && { specs: source.specs }),
    ...(source.scopes && { scopes: source.scopes }),
    ...(source.schemas && { schemas: source.schemas }),
  };
  const index = { source: canonical, interests, controllers, reducers };
  const actions = progress(index, spec, allScopes);
  checkCompletion(index, spec, allScopes);
  const outcomesByAction = new Map<string, readonly string[]>(
    Object.entries(spec.effects).map(([action, effect]) => [action, Object.keys(effect.outcomes)]),
  );
  const producedEvents = collectProducedEvents(actions, controllers, { reducers, outcomesByAction });
  const allMonitors = [...(source.specs ?? []), ...(options?.extraSpecs ?? [])];
  const specs = validateMonitors(allMonitors, { producedEvents, controllers, outcomesByAction });
  return { ...index, actions, specs };
}

export type { Indexes };
export { indexProgram };
