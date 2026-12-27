import type { ControllerIntent, Exit, Reducer } from "@seatd/program/program";
import type { Handle, Rule } from "./binding.ts";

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

export type { Flow };
export { flow, reachable };
