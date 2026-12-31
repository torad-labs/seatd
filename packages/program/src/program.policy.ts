import { checkClusterProgress } from "./cluster-progress.policy.ts";
import { checkCompletion } from "./completion.policy.ts";
import { union } from "./declarations.policy.ts";
import { isStateValue } from "./expr.policy.ts";
import { compareKey } from "./field-schema.policy.ts";
import { validateMonitors } from "./monitor.policy.ts";
import type {
  Capability,
  CheckObjective,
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
  possibleFromIntent,
  validatePatch,
  withExpiryRoutes,
} from "./program-checks.policy.ts";
import {
  checkExitReads,
  MAX_PROGRAM_FIELDS,
  requireBoundedRecord,
  requireToken,
} from "./program-input-checks.policy.ts";
import { acknowledgement, enqueueDestinations, isSuccessfulStop } from "./proof-events.policy.ts";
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
  if (!Array.isArray(rules) || rules.length > MAX_PROGRAM_FIELDS) {
    throw new Error("Expected bounded rules");
  }
  const rows = new Map<string, T>();
  for (const rule of rules) {
    requireToken(rule.id);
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

interface Position {
  event: string;
  depth: number;
}

// Delivery and expiry do not issue work. Charge the action on the expiry route, if any.
function followExit(exit: Exit, spec: Contract, position: Position, queue: Position[]): void {
  let next = position;
  if (exit.kind === "request" || exit.kind === "attach") {
    if (position.depth >= spec.limit) {
      return;
    }
    next = { ...position, depth: position.depth + 1 };
  }
  const continuation = enqueueDestinations(queue, next, exit, spec);
  if (continuation) {
    followExit(continuation, spec, next, queue);
  }
}

function resolvedExits(
  index: Omit<Indexes, "actions" | "specs">,
  event: string,
): ReturnType<typeof possibleFromIntent> {
  const rule = index.controllers[event];
  if (!rule) {
    throw new Error(`Missing resolution for ${event}`);
  }
  return possibleFromIntent(rule.intent, index.reducers[event], rule.id);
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
      const exits = resolvedExits(index, event);
      collectActions(exits, actions);
      if (exits.flatMap(withExpiryRoutes).some(isSuccessfulStop)) {
        pendingProofs.delete(event);
      }
      for (const exit of exits) {
        followExit(exit, spec, { event, depth }, queue);
      }
    }
  }
  if (pendingProofs.size > 0) {
    throw new Error(
      `${index.source.name} → program.started: proof unreachable within budget: ${[...pendingProofs].join(", ")}`,
    );
  }
  const missing = Object.keys(index.controllers).find((event) => !reached.has(event));
  if (missing !== undefined) {
    throw new Error(`${missing}: unreachable subscription`);
  }
  return actions;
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

function checkRuleExits(
  rule: Controller,
  reducer: Reducer | undefined,
  { source, spec }: { source: Source; spec: Contract },
): void {
  for (const exit of possibleFromIntent(rule.intent, reducer, rule.id)) {
    try {
      checkExitReads(exit, source.initial, { spec, when: rule.when });
    } catch (error) {
      if (!(error instanceof Error)) {
        throw error;
      }
      throw new Error(`${rule.id}: ${error.message}`, { cause: error });
    }
  }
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
    validatePatch(reducer, source.initial, { fields, id: reducer?.id ?? rule.id });
    checkChoiceContext(rule.intent, source.initial, rule.id);
    checkRuleExits(rule, reducer, { source, spec });
    if (reducer) {
      reducers[event] = reducer;
    }
    controllers[event] = rule;
    interests[event] = spec.scope;
  }
  return { controllers, interests, reducers };
}

// Resolve required outcomes before comparing derived cluster rule IDs, so a
// deleted handler is diagnosed at the missing event rather than its container.
function declaredClusters(source: Source, objective: CheckObjective): readonly ClusterSpec[] | undefined {
  if (!objective.clusters) {
    return source.clusters;
  }
  return union("cluster", [...objective.clusters, ...(source.clusters ?? [])], (unit) => unit.name);
}
function checkInitial(source: Source): void {
  requireBoundedRecord(source.initial);
  for (const value of Object.values(source.initial)) {
    if (!isStateValue(value)) {
      throw new Error("Expected bounded JSON initial state");
    }
  }
}
function indexProgram(
  source: Source,
  spec: Contract,
  options: {
    readonly purpose: "admission" | "historical-prefix";
    readonly objective: CheckObjective;
    readonly extraSpecs?: readonly SpecMonitor[];
    readonly extraScopes?: readonly ScopeSpec[];
    readonly extraCaps?: readonly Capability[];
  },
): Indexes {
  requireToken(source.name);
  const events = vocabulary(spec, source.schemas);
  checkInitial(source);
  const { controllers, interests, reducers } = buildTables(source, spec, events);
  checkEmitAcyclicity(
    controllers,
    (rule, reducer) => possibleFromIntent(rule.intent, reducer, rule.id),
    reducers,
  );
  const allScopes = validateScopes(
    [...(source.scopes ?? []), ...(options.extraScopes ?? [])],
    new Set(events.keys()),
  );
  const clusters = declaredClusters(source, options.objective);
  const caps = options.extraCaps ?? source.caps;
  validateClusters(clusters, caps);
  const canonical: Source = {
    name: source.name,
    initial: source.initial,
    rules: Object.values(controllers),
    reducers: Object.values(reducers),
    ...(source.input !== undefined && { input: source.input }),
    ...(source.endpoint && { endpoint: source.endpoint }),
    ...(caps && { caps }),
    ...(clusters && { clusters }),
    ...(source.specs && { specs: source.specs }),
    ...(source.scopes && { scopes: source.scopes }),
    ...(source.schemas && { schemas: source.schemas }),
  };
  const index = { source: canonical, interests, controllers, reducers };
  const actions = progress(index, spec, allScopes);
  if (options.purpose === "admission") {
    checkClusterProgress({ ...index, objective: options.objective }, spec, allScopes);
  }
  checkCompletion(index, spec, allScopes);
  const roots = seedQueue(allScopes).map((seed) => seed.event);
  const allMonitors = [...(source.specs ?? []), ...(options.extraSpecs ?? [])];
  const specs = validateMonitors(allMonitors, { roots, events, controllers, contract: spec });
  return { ...index, actions, specs };
}

export type { Indexes };
export { indexProgram };
