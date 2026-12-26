import type { Contract, Controller, Effect, Exit, Fields, Reducer, Shape, Source } from "./program.types.ts";
import { isRecord } from "./schema.policy.ts";

const token = /^[a-zA-Z][a-zA-Z0-9_.-]{0,127}$/u;
const maximum = 64;
function name(value: unknown): asserts value is string {
  if (typeof value !== "string" || !token.test(value) || Object.hasOwn(Object.prototype, value)) {
    throw new Error("Invalid program identity");
  }
}

function record(value: unknown): void {
  if (!isRecord(value) || Object.keys(value).length > maximum) {
    throw new Error("Expected bounded program fields");
  }
  for (const key of Object.keys(value)) {
    name(key);
  }
}

function schema(value: Shape): void {
  record(value);
  for (const field of Object.values(value)) {
    if (!["string", "boolean", "number"].includes(field)) {
      throw new Error("Invalid field schema");
    }
  }
}

function vocabulary(spec: Contract): Map<string, Shape> {
  const { scope, effects, proof, limit } = spec;
  name(scope);
  name(proof);
  record(effects);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > maximum) {
    throw new Error("Expected finite request budget");
  }
  const events = new Map<string, Shape>([["program.started", { subject: "string" }]]);
  for (const [action, effect] of Object.entries(effects)) {
    schema(effect.input);
    record(effect.outcomes);
    if (Object.keys(effect.outcomes).length === 0) {
      throw new Error(`${action}: no outcomes`);
    }
    for (const [event, shape] of Object.entries(effect.outcomes)) {
      if (events.has(event) || event.startsWith("check.")) {
        throw new Error(`${action}: ambiguous or reserved outcome ${event}`);
      }
      schema(shape);
      events.set(event, shape);
    }
  }
  if (!events.has(proof) || proof === "program.started") {
    throw new Error("Expected an independently produced proof");
  }
  return events;
}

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

function validatePatch(patch: Reducer["patch"], state: Fields, options: { fields: Shape; id: string }): void {
  record(patch);
  for (const [key, field] of Object.entries(patch)) {
    name(field);
    if (!Object.hasOwn(state, key) || typeof state[key] !== options.fields[field]) {
      throw new Error(`${options.id}: cannot write ${field} to ${key}`);
    }
  }
}

function checkReads(exit: Exit, state: Fields, options: { spec: Contract; when: string }): void {
  if (exit.kind === "stop") {
    if (
      exit.disposition === "failure" ||
      (exit.disposition === "success" && options.when === options.spec.proof)
    ) {
      return;
    }
    throw new Error(`${options.when}: missing independent proof`);
  }
  name(exit.action);
  const effect = options.spec.effects[exit.action];
  if (exit.kind !== "request" || !effect) {
    throw new Error(`${options.when}: undeclared effect`);
  }
  record(exit.reads);
  if (Object.keys(exit.reads).length !== Object.keys(effect.input).length) {
    throw new Error("Incomplete effect input");
  }
  for (const [field, key] of Object.entries(exit.reads)) {
    name(key);
    if (!Object.hasOwn(state, key) || typeof state[key] !== effect.input[field]) {
      throw new Error(`${options.when}: invalid read ${key}`);
    }
  }
}

/** A choice is total and disjoint over a freshly supplied Boolean, not an opaque callback. */
function possible(rule: Controller, patch: Reducer["patch"]): readonly Exit[] {
  const { intent } = rule;
  if (intent.kind !== "choose") {
    return [intent];
  }
  name(intent.field);
  if (!Object.hasOwn(patch, intent.field)) {
    throw new Error(`${rule.id}: choice requires a fresh reduction`);
  }
  return [intent.yes, intent.no];
}

interface Indexes {
  readonly source: Source;
  readonly actions: ReadonlySet<string>;
  readonly interests: Readonly<Record<string, string>>;
  readonly controllers: Readonly<Record<string, Controller>>;
  readonly reducers: Readonly<Record<string, Reducer>>;
}

function checkRoute(
  rule: Controller,
  patch: Reducer["patch"],
  options: { state: Fields; spec: Contract; fields: Shape },
): void {
  const { state, spec, fields } = options;
  validatePatch(patch, state, { fields, id: rule.id });
  if (rule.intent.kind === "choose" && typeof state[rule.intent.field] !== "boolean") {
    throw new Error(`${rule.id}: expected Boolean choice`);
  }
  for (const exit of possible(rule, patch)) {
    checkReads(exit, state, { spec, when: rule.when });
  }
}

function destinations(exits: readonly Exit[], spec: Contract): string[] {
  return exits.flatMap((exit) => {
    if (exit.kind === "stop") {
      return [];
    }
    const effect: Effect | undefined = spec.effects[exit.action];
    if (!effect) {
      throw new Error(`Unknown action ${exit.action}`);
    }
    return Object.keys(effect.outcomes);
  });
}

function collectActions(exits: readonly Exit[], actions: Set<string>): void {
  for (const exit of exits) {
    if (exit.kind === "request") {
      actions.add(exit.action);
    }
  }
}

function progress(index: Omit<Indexes, "actions">, spec: Contract): ReadonlySet<string> {
  const actions = new Set<string>();
  const queue = [{ event: "program.started", depth: 0 }];
  const reached = new Set<string>();
  let hasSuccess = false;
  for (const { event, depth } of queue) {
    if (!reached.has(event)) {
      reached.add(event);
      const rule = index.controllers[event];
      if (!rule) {
        throw new Error(`Missing resolution for ${event}`);
      }
      const exits = possible(rule, index.reducers[event]?.patch ?? {});
      collectActions(exits, actions);
      hasSuccess ||= exits.some((exit) => exit.kind === "stop" && exit.disposition === "success");
      if (depth < spec.limit) {
        queue.push(...destinations(exits, spec).map((next) => ({ event: next, depth: depth + 1 })));
      }
    }
  }
  if (!hasSuccess) {
    throw new Error(`${index.source.name} → program.started: proof unreachable within budget`);
  }
  for (const event of Object.keys(index.controllers)) {
    if (!reached.has(event)) {
      throw new Error(`${event}: unreachable subscription`);
    }
  }
  return actions;
}

function indexProgram(source: Source, spec: Contract): Indexes {
  name(source.name);
  const events = vocabulary(spec);
  const ids = new Set<string>();
  const { initial } = source;
  record(initial);
  for (const value of Object.values(initial)) {
    if (typeof value !== "boolean" && typeof value !== "string" && !Number.isFinite(value)) {
      throw new Error("Expected scalar initial state");
    }
  }
  const controls = bind(source.rules, ids, { events });
  const patches = bind(source.reducers, ids, { events });
  const controllers: Record<string, Controller> = {};
  const interests: Record<string, string> = {};
  const reducers: Record<string, Reducer> = {};
  for (const event of [...events.keys()].toSorted()) {
    const rule = controls.get(event);
    const fields = events.get(event);
    if (!(rule && fields)) {
      throw new Error(`${source.name} → ${event}: missing resolution`);
    }
    const reducer = patches.get(event);
    checkRoute(rule, reducer?.patch ?? {}, { state: initial, spec, fields });
    if (reducer) {
      reducers[event] = reducer;
    }
    controllers[event] = rule;
    interests[event] = spec.scope;
  }
  const canonical = {
    name: source.name,
    initial,
    rules: Object.values(controllers),
    reducers: Object.values(reducers),
  };
  const index = { source: canonical, interests, controllers, reducers };
  return { ...index, actions: progress(index, spec) };
}

export type { Indexes };
export { indexProgram, vocabulary };
