import { compareKey } from "./field-schema.policy.ts";
import { possibleFromIntent } from "./program-checks.policy.ts";
import type { Exit, Source } from "./program-data.types.ts";
import { isSuccessfulStop } from "./proof-events.policy.ts";

function exitsByEvent(source: Source): Map<string, readonly Exit[]> {
  const patches = new Map(source.reducers.map((reducer) => [reducer.when, reducer]));
  return new Map(
    source.rules.map((rule) => [rule.when, possibleFromIntent(rule.intent, patches.get(rule.when), rule.id)]),
  );
}

/** Follow only local steps. An outcome reached after a request is never an entry action. */
function firstActions(index: ReadonlyMap<string, readonly Exit[]>): string[] {
  const queue = ["program.started"];
  const seen = new Set<string>();
  const actions = new Set<string>();
  const wakes = new Set<string>();
  let hasDelay = false;
  function follow(exit: Exit): void {
    switch (exit.kind) {
      case "emit":
        queue.push(exit.port);
        break;
      case "request":
        actions.add(exit.action);
        break;
      case "attach":
        actions.add(exit.port);
        break;
      case "awakeable":
        if (exit.isTimer === true) {
          hasDelay = true;
        } else {
          wakes.add(exit.port);
          queue.push(exit.port);
        }
        follow(exit.onExpire);
        break;
      case "stop":
        break;
      default:
        throw new Error("Unknown startup intent");
    }
  }
  for (const event of queue) {
    if (!seen.has(event)) {
      seen.add(event);
      for (const exit of index.get(event) ?? []) {
        follow(exit);
      }
    }
  }
  if (actions.size === 0) {
    if (wakes.size > 0) {
      return [...wakes].toSorted(compareKey);
    }
    if (hasDelay) {
      return ["delay"];
    }
    return [];
  }
  return [...actions].toSorted(compareKey);
}

function initialPath(event: string, prior: ReadonlyMap<string, string>): string[] {
  const path = [event];
  let previous = prior.get(event);
  while (previous !== undefined) {
    path.unshift(previous);
    previous = prior.get(previous);
  }
  return path;
}

function hasSuccessfulTerminal(exit: Exit): boolean {
  if (exit.kind === "awakeable" && exit.isTimer === true) {
    return hasSuccessfulTerminal(exit.onExpire);
  }
  return isSuccessfulStop(exit);
}

function collectLocalEmitPorts(exit: Exit, ports: string[]): void {
  if (exit.kind === "emit") {
    ports.push(exit.port);
  } else if (exit.kind === "awakeable" && exit.isTimer === true) {
    collectLocalEmitPorts(exit.onExpire, ports);
  }
}

function requireInitialEvidence(index: ReadonlyMap<string, readonly Exit[]>): void {
  // An internal emission or timer delay is plumbing. Without a monitor it cannot certify its own input.
  const queue = ["program.started"];
  const prior = new Map<string, string>();
  for (const event of queue) {
    for (const exit of index.get(event) ?? []) {
      const emitPorts: string[] = [];
      collectLocalEmitPorts(exit, emitPorts);
      for (const port of emitPorts) {
        if (!prior.has(port) && port !== "program.started") {
          prior.set(port, event);
          queue.push(port);
        }
      }
      if (hasSuccessfulTerminal(exit)) {
        const path = initialPath(event, prior);
        throw new Error(`${path.join(" → ")}: missing independent proof`);
      }
    }
  }
}

function terminalProofs(index: ReadonlyMap<string, readonly Exit[]>): string[] {
  const events: string[] = [];
  for (const [event, exits] of index) {
    if (exits.some(hasSuccessfulTerminal)) {
      events.push(event);
    }
  }
  return events.toSorted(compareKey);
}

export { exitsByEvent, firstActions, requireInitialEvidence, terminalProofs };
