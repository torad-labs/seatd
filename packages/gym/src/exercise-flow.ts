import type { Binding, ControllerIntent, Exit, Port, Reducer, Shape, Source } from "@seatd/program/program";
import { bindRule, type Handle, type Refusal, type Rule, type Scope } from "./binding.ts";
import { project } from "./grading.ts";

interface Edge {
  readonly event: string;
  readonly action?: string;
}

type Flow = ReadonlyMap<string, readonly Edge[]>;

function alternatives(intent: ControllerIntent): Exit[] {
  if (intent.kind === "match") {
    return intent.branches.flatMap((branch) => alternatives(branch.intent));
  }
  if (intent.kind === "choose") {
    if ("options" in intent) {
      return Object.values(intent.options);
    }
    return [intent.yes, intent.no];
  }
  return [intent];
}

function edges(exit: Exit, outcomes: ReadonlyMap<string, string[]>): Edge[] {
  switch (exit.kind) {
    case "request": {
      const { action, reply } = exit;
      const paths: Edge[] = (outcomes.get(action) ?? []).map((event) => ({ event, action }));
      if (reply) {
        paths.push({ event: reply.wake.port, action }, ...edges(reply.wake.onExpire, outcomes));
      }
      return paths;
    }
    case "awakeable":
      return [{ event: exit.port }, ...edges(exit.onExpire, outcomes)];
    case "attach":
    case "emit":
      return [{ event: exit.port }];
    case "stop":
      return [];
    default:
      throw new Error("Unknown exercise exit");
  }
}

function flow(bindings: readonly Handle[], rules: readonly (Rule | Reducer)[]): Flow {
  const outcomes = new Map<string, string[]>();
  for (const binding of bindings) {
    for (const [key, operation] of Object.entries(binding.operations)) {
      outcomes.set(`${binding.id}.${key}`, Object.keys(operation.outcomes));
    }
  }
  const graph = new Map<string, Edge[]>();
  for (const rule of rules) {
    if ("intent" in rule) {
      graph.set(
        rule.when,
        alternatives(rule.intent).flatMap((exit) => edges(exit, outcomes)),
      );
    }
  }
  return graph;
}

function reachable(graph: Flow, roots: readonly string[]): Set<string> {
  const events = new Set(roots);
  for (const event of events) {
    for (const edge of graph.get(event) ?? []) {
      events.add(edge.event);
    }
  }
  return events;
}

function participantLocals(
  name: string,
  participant: Source,
  ports: { input: Port; result: Port; sealed: ReadonlySet<string>; refusals: ReadonlyMap<string, Refusal> },
): Map<string, string> {
  const { input, result, sealed, refusals } = ports;
  const locals = new Map<string, string>([
    [input.name, `${name}.${input.name}`],
    [result.name, `${name}.${result.name}`],
  ]);
  for (const rule of participant.rules) {
    for (const key of [...(rule.emits ?? []), ...(rule.wakes ?? [])]) {
      locals.set(key, `${name}.${key}`);
    }
  }
  const refusalEvents = new Set([...refusals.values()].map(({ event }) => event));
  for (const event of refusalEvents) {
    if (sealed.has(event) || locals.has(event) || locals.has(`refusal.${event}`)) {
      throw new Error(`Invalid refusal event: ${event}`);
    }
    locals.set(event, `${name}.refusal.${event}`);
  }
  return locals;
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

function reachableParticipant(
  bound: (Rule | Reducer)[],
  scope: Scope,
  caps: readonly Binding[],
  roots: string[],
): (Rule | Reducer)[] {
  if (!scope.refusals || scope.refusals.size === 0) {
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

export type { Flow };
export { flow, participantLocals, reachableParticipant, scopedRules };
