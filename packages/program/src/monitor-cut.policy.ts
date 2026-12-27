import { isCertified, toTransitions } from "./monitor-runtime.policy.ts";
import type { Controller, ControllerIntent, Exit, SpecMonitor } from "./program.types.ts";

type Order = -1 | 0 | 1;

function compareText(left: string, right: string): Order {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

function collectExits(intent: ControllerIntent): readonly Exit[] {
  if (intent.kind === "choose") {
    if ("options" in intent) {
      return Object.values(intent.options);
    }
    return [intent.yes, intent.no];
  }
  if (intent.kind === "match") {
    return intent.branches.flatMap((branch) => collectExits(branch.intent));
  }
  if (intent.kind === "awakeable") {
    return [intent, intent.onExpire];
  }
  return [intent];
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
      return [exit.port, ...nextEventsFromExit(exit.onExpire, outcomesByAction)];
    case "attach":
      return outcomesByAction.get(exit.port) ?? [exit.port];
    case "stop":
      return [];
    default:
      return [];
  }
}

function stepMonitorStates(
  monitors: readonly SpecMonitor[],
  currentSets: readonly ReadonlySet<string>[],
  event: string,
): ReadonlySet<string>[] {
  return monitors.map((monitor, idx) => {
    const states = currentSets[idx] ?? new Set<string>();
    const next = new Set<string>();
    for (const stateName of states) {
      const raw = monitor.states[stateName]?.on?.[event];
      if (raw) {
        const transitions = toTransitions(raw);
        for (const transition of transitions) {
          next.add(transition.to);
        }
        if (transitions.every((transition) => transition.guard !== undefined)) {
          next.add(stateName);
        }
      } else {
        next.add(stateName);
      }
    }
    return next;
  });
}

function assertSealedCut(
  monitors: readonly SpecMonitor[],
  afterSets: readonly ReadonlySet<string>[],
  options: { readonly path: readonly string[]; readonly disposition: string },
): void {
  for (let idx = 0; idx < monitors.length; idx += 1) {
    const monitor = monitors[idx];
    const possibleStates = [...(afterSets[idx] ?? [])];
    const hotState = possibleStates.find((st) => monitor?.states[st]?.kind === "hot");
    if (monitor && hotState !== undefined) {
      throw new Error(
        `UNSEALED_CUT: ${options.path.join(" → ")} → stop(${options.disposition}) while monitor ${monitor.name} is hot (${hotState})`,
      );
    }
    if (monitor && !possibleStates.some((st) => isCertified(monitor, st))) {
      throw new Error(
        `UNSEALED_CUT: ${options.path.join(" → ")} → stop(${options.disposition}) while monitor ${monitor.name} is uncertified (${possibleStates.join("/")})`,
      );
    }
  }
}

function expandCutNode(
  monitors: readonly SpecMonitor[],
  controller: Controller,
  options: {
    readonly afterSets: readonly ReadonlySet<string>[];
    readonly path: readonly string[];
    readonly outcomesByAction: ReadonlyMap<string, readonly string[]>;
    readonly queue: {
      readonly event: string;
      readonly stateSets: readonly ReadonlySet<string>[];
      readonly path: readonly string[];
    }[];
  },
): void {
  for (const exit of collectExits(controller.intent)) {
    if (exit.kind === "stop" && (exit.disposition === "success" || exit.disposition === "graduated")) {
      assertSealedCut(monitors, options.afterSets, { path: options.path, disposition: exit.disposition });
    }
    for (const nextEvent of nextEventsFromExit(exit, options.outcomesByAction)) {
      options.queue.push({
        event: nextEvent,
        stateSets: options.afterSets,
        path: [...options.path, nextEvent],
      });
    }
  }
}

/** Reject any reachable stop("success") while a required monitor can remain hot or uncertified. */
function checkUnsealedCut(
  monitors: readonly SpecMonitor[],
  controllers: Readonly<Record<string, Controller>>,
  outcomesByAction: ReadonlyMap<string, readonly string[]>,
): void {
  if (monitors.length === 0) {
    return;
  }
  const startSets = monitors.map((monitor) => new Set([monitor.initial]));
  const visited = new Set<string>();
  const queue = [{ event: "program.started", stateSets: startSets, path: ["program.started"] }];
  for (const node of queue) {
    const afterSets = stepMonitorStates(monitors, node.stateSets, node.event);
    const key = `${node.event}|${afterSets.map((s) => [...s].toSorted(compareText).join(",")).join(";")}`;
    const controller = controllers[node.event];
    if (controller && !visited.has(key)) {
      visited.add(key);
      expandCutNode(monitors, controller, { afterSets, path: node.path, outcomesByAction, queue });
    }
  }
}

export { checkUnsealedCut, compareText };
