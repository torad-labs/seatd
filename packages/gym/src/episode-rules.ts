import { expr } from "@seatd/program/expr";
import {
  type ControllerIntent,
  type Expr,
  type Port,
  port,
  type RequestIntent,
  type Shape,
} from "@seatd/program/program";
import type { Rule } from "./binding.ts";
import type { Common } from "./exercise.ts";
import { project } from "./grading.ts";

type Operation = NonNullable<Common["world"]["operations"][string]>;

function outcome(operation: Operation): Port {
  const outcomes = new Map<string, Shape>(Object.entries(operation.outcomes));
  const key = operation.success ?? outcomes.keys().next().value;
  if (key === undefined || key.length === 0 || !outcomes.has(key)) {
    throw new Error("World operation requires a declared success outcome");
  }
  return port(key, outcomes.get(key));
}

function fence(shape: Shape): void {
  if (shape.epoch !== "string" || shape.observationVersion !== "string") {
    throw new Error("Interactive world requires epoch and observationVersion");
  }
}

function guard(rule: Rule, condition: Expr, failure: Port, reason: string): Rule {
  let branches: Extract<ControllerIntent, { kind: "match" }>["branches"];
  if (rule.intent.kind === "match") {
    ({ branches } = rule.intent);
  } else {
    branches = [{ intent: rule.intent }];
  }
  return {
    ...rule,
    emits: [...new Set([...(rule.emits ?? []), failure.name])],
    ports: { ...rule.ports, [failure.name]: failure.schema },
    intent: {
      kind: "match",
      branches: [
        {
          guard: expr.not(condition),
          intent: { kind: "emit", port: failure.name, payload: { reason: expr.lit(reason) } },
        },
        ...branches,
      ],
    },
  };
}

function onFailure(name: string, event: string, incomplete: Port): Rule {
  return {
    id: `${name}.failed.${event}`,
    when: event,
    emits: [incomplete.name],
    ports: { [incomplete.name]: incomplete.schema },
    intent: { kind: "emit", port: incomplete.name, payload: { reason: expr.lit(event) } },
  };
}

function request(
  name: string,
  when: Port,
  owner: string,
  operation: { key: string; shape: Shape },
): Rule & { intent: RequestIntent } {
  const { key, shape } = operation;
  const action = `${owner}.${key}`;
  return {
    id: `${name}.request.${when.name}`,
    when: when.name,
    requests: [action],
    intent: { kind: "request", action, cap: owner, reads: {}, payload: project(shape) },
  };
}

function countStep(intent: ControllerIntent, action: string): boolean {
  if ("onExit" in intent && intent.onExit?.some((cleanup) => cleanup.action === action)) {
    throw new Error("Episode transitions cannot run as cleanup");
  }
  if (intent.kind === "awakeable" && countStep(intent.onExpire, action)) {
    throw new Error("Episode transitions require a current observation, not a timeout");
  }
  if (intent.kind === "request") {
    if (intent.reply) {
      countStep(intent.reply.wake, action);
    }
    return action === intent.action;
  }
  if (intent.kind === "match") {
    return intent.branches.map((branch) => countStep(branch.intent, action)).includes(true);
  }
  if (intent.kind === "choose") {
    if ("options" in intent) {
      return Object.values(intent.options)
        .map((exit) => countStep(exit, action))
        .includes(true);
    }
    const exits = [intent.yes, intent.no];
    return exits.map((exit) => countStep(exit, action)).includes(true);
  }
  return false;
}

// Preserve terminal result branches, but never let a custom fallback (or
// a menu containing a step) send another action after natural termination.
function terminalFence(rule: Rule, action: string, incomplete: Port): Rule {
  const terminal = expr.event("terminal");
  if (rule.intent.kind !== "match") {
    return guard(rule, expr.not(terminal), incomplete, "Already terminated");
  }
  const branches = rule.intent.branches.flatMap((branch) => {
    if (!countStep(branch.intent, action)) {
      return [branch];
    }
    let condition = terminal;
    if (branch.guard) {
      condition = expr.and(terminal, branch.guard);
    }
    const blocked = {
      guard: condition,
      intent: {
        kind: "emit" as const,
        port: incomplete.name,
        payload: { reason: expr.lit("Already terminated") },
      },
    };
    return [blocked, branch];
  });
  return { ...rule, intent: { kind: "match", branches } };
}

export type { Operation };
export { countStep, fence, guard, onFailure, outcome, request, terminalFence };
