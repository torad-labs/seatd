import { canonical } from "./declarations.policy.ts";
import { isCertified, toTransitions } from "./monitor-runtime.policy.ts";
import type { ControllerIntent, Exit, Expr, Shape, SpecMonitor } from "./program-data.types.ts";

interface Path {
  readonly exit: Exit;
  readonly hasExpired?: boolean;
  readonly hasCost?: boolean;
  readonly facts: ReadonlyMap<string, boolean>;
}

/** A monitor's private state and a controller's state are never the same input. */
function eventKey(guard: Expr): string | undefined {
  const key = canonical(guard);
  if (key.includes('"op":"state"')) {
    return;
  }
  return key;
}
function decision(guard: Expr | undefined, facts: ReadonlyMap<string, boolean>): boolean | undefined {
  if (!guard) {
    return true;
  }
  if (guard.op === "lit") {
    return guard.value === true;
  }
  const key = eventKey(guard);
  if (key !== undefined) {
    return facts.get(key);
  }
  return undefined;
}
function remember(facts: Map<string, boolean>, guard: Expr, shape: Shape, isTrue: boolean): void {
  const key = eventKey(guard);
  if (key === undefined) {
    return;
  }
  facts.set(key, isTrue);
  if (guard.op === "not" && guard.arg.op === "not" && guard.arg.truthy) {
    const field = guard.arg.arg;
    if (field.op === "event" && field.path.length === 1 && shape[field.path[0] ?? ""] === "boolean") {
      facts.set(canonical({ op: "eq", left: field, right: { op: "lit", value: true } }), isTrue);
      facts.set(canonical({ op: "eq", left: field, right: { op: "lit", value: false } }), !isTrue);
    }
  }
}
function matchPaths(
  intent: Extract<ControllerIntent, { kind: "match" }>,
  shape: Shape,
  facts: ReadonlyMap<string, boolean>,
): Path[] {
  const previous = new Map(facts);
  const result: Path[] = [];
  for (const branch of intent.branches) {
    const applies = decision(branch.guard, previous);

    if (applies !== false) {
      const selected = new Map(previous);
      if (branch.guard) {
        remember(selected, branch.guard, shape, true);
      }
      result.push(...paths(branch.intent, shape, selected));
    }
    if (applies === true) {
      break;
    }
    if (branch.guard) {
      remember(previous, branch.guard, shape, false);
    }
  }
  return result;
}
function paths(
  intent: ControllerIntent,
  shape: Shape,
  facts: ReadonlyMap<string, boolean> = new Map(),
): Path[] {
  if (intent.kind === "match") {
    return matchPaths(intent, shape, facts);
  }
  if (intent.kind === "choose") {
    if ("options" in intent) {
      return Object.values(intent.options).flatMap((choice) => paths(choice, shape, facts));
    }
    const choices = [intent.yes, intent.no];
    return choices.flatMap((choice) => paths(choice, shape, facts));
  }
  if (intent.kind === "request" && intent.reply) {
    return [
      { exit: intent, facts },
      ...paths(intent.reply.wake.onExpire, shape, facts).map((path) => ({
        ...path,
        hasExpired: true,
        hasCost: true,
      })),
    ];
  }
  if (intent.kind === "awakeable") {
    return [
      { exit: intent, facts },
      ...paths(intent.onExpire, shape, facts).map((path) => ({ ...path, hasExpired: true })),
    ];
  }
  return [{ exit: intent, facts }];
}
interface Transition {
  state: string;
  isOpaque: boolean;
}
function possible(
  monitor: SpecMonitor,
  from: string,
  context: { event: string; facts: ReadonlyMap<string, boolean> },
): Transition[] {
  const raw = monitor.states[from]?.on?.[context.event];
  const result: Transition[] = [];
  let isOpaque = false;
  if (raw) {
    for (const transition of toTransitions(raw)) {
      const applies = decision(transition.guard, context.facts);
      if (transition.guard && eventKey(transition.guard) === undefined) {
        isOpaque = true;
      }
      if (applies !== false) {
        result.push({ state: transition.to, isOpaque });
      }
      if (applies === true) {
        return result;
      }
    }
  }
  result.push({ state: from, isOpaque });
  return result;
}

function unsafeSuccess(monitor: SpecMonitor, states: readonly Transition[]): string | undefined {
  const hot = states.find((candidate) => monitor.states[candidate.state]?.kind === "hot");
  if (hot) {
    return `hot (${hot.state})`;
  }
  const certified = states.some((candidate) => isCertified(monitor, candidate.state));
  // Dynamic private-state predicates remain a runtime settlement obligation.
  if (
    states.some((candidate) => !(isCertified(monitor, candidate.state) || (certified && candidate.isOpaque)))
  ) {
    return `uncertified (${states.map((candidate) => candidate.state).join("/")})`;
  }
}

function nextEventsFromExit(
  exit: Exit,
  outcomesByAction: ReadonlyMap<string, readonly string[]>,
): readonly string[] {
  switch (exit.kind) {
    case "emit":
      return [exit.port];
    case "request": {
      const outcomes = outcomesByAction.get(exit.action) ?? [];
      if (!exit.reply) {
        return outcomes;
      }
      const { accepted, wake } = exit.reply;
      return [
        ...outcomes.filter((event) => event !== accepted),
        ...nextEventsFromExit(wake, outcomesByAction),
      ];
    }
    case "awakeable":
      return [exit.port];
    case "attach":
      return outcomesByAction.get(exit.port) ?? [exit.port];
    case "stop":
      return [];
    default:
      return [];
  }
}

export { nextEventsFromExit, paths, possible, unsafeSuccess };
