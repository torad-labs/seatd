import { expr, MAX_ARRAY } from "@seatd/program/expr";
import type {
  ControllerIntent,
  Expr,
  Fields,
  Port,
  Reducer,
  RequestIntent,
  Shape,
} from "@seatd/program/program";
import type { Rule } from "./binding.ts";
import type { Common, Limits } from "./exercise-budget.ts";
import { project } from "./grading.ts";

type Operation = NonNullable<Common["world"]["operations"][string]>;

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

interface WorldEpisode extends Common {
  readonly limits: Limits;
  readonly mode?: "interactive" | "native";
  readonly rules?: readonly (Rule | Reducer)[];
  readonly input?: Port;
  readonly result?: Port;
  readonly initial?: Fields;
}

interface EpisodePorts {
  readonly input: Port;
  readonly result: Port;
  readonly incomplete: Port;
  readonly reset: Operation;
  readonly apply: Operation;
  readonly allowed: ReadonlyMap<string, string>;
  readonly rules: Rule[];
  readonly reducers: Reducer[];
}

interface EpisodeState {
  epoch: string;
  revision: string;
  revisions: string;
  pages: string;
  turns: string;
  valid: string;
  ended: string;
  ready: Port;
  advanced: Port;
}

function defaultRules(name: string, config: WorldEpisode, ports: EpisodePorts, state: EpisodeState): void {
  const { world } = config;
  const { input, result, reset, apply, rules } = ports;
  const { ready, advanced } = state;
  const starting = rules.find((rule) => rule.when === input.name);
  if (starting && !(starting.intent.kind === "request" && starting.intent.action === `${world.id}.reset`)) {
    throw new Error("An interactive episode must start with a trusted reset");
  }
  if (!starting) {
    rules.push(request(name, input, world.id, { key: "reset", shape: reset.input }));
  }
  if ((config.rules?.length ?? 0) === 0) {
    rules.push(request(name, ready, world.id, { key: "apply", shape: apply.input }));
    const next = request(name, advanced, world.id, { key: "apply", shape: apply.input });
    rules.push({
      ...next,
      emits: [result.name],
      ports: { [result.name]: result.schema },
      intent: {
        kind: "match",
        branches: [
          {
            guard: expr.eq(expr.event("terminal"), expr.lit(true)),
            intent: { kind: "emit", port: result.name, payload: project(result.schema) },
          },
          { intent: next.intent },
        ],
      },
    });
  }
}

function revisionHistory(
  revisions: string,
  pages: string,
): { seen: Expr; historyPatch: Expr; revisionPatch: Expr } {
  // Keep exact versions in bounded pages so long episodes never evict earlier observations.
  const version = expr.event("observationVersion");
  const page = expr.state(revisions);
  const history = expr.state(pages);
  const full = expr.eq(expr.len(page), expr.lit(MAX_ARRAY));
  const seen = expr.or(
    expr.includes(page, version),
    expr.some(history, { binding: "page", predicate: expr.includes(expr.var("page"), version) }),
  );
  return {
    seen,
    historyPatch: expr.if(full, { whenTrue: expr.append(history, page), whenFalse: history }),
    revisionPatch: expr.if(full, { whenTrue: expr.array([version]), whenFalse: expr.append(page, version) }),
  };
}

function addReducers(name: string, state: EpisodeState, reducers: Reducer[]): void {
  const { epoch, revision, revisions, pages, turns, valid, ended, ready, advanced } = state;
  const { seen, historyPatch, revisionPatch } = revisionHistory(revisions, pages);
  const version = expr.event("observationVersion");
  const fences: Reducer[] = [
    {
      id: `${name}.baseline`,
      when: ready.name,
      patch: { [epoch]: "epoch", [revision]: "observationVersion" },
      compute: {
        [valid]: expr.eq(expr.state(epoch), expr.lit("")),
        [revisions]: expr.array([version]),
      },
    },
    {
      id: `${name}.advance`,
      when: advanced.name,
      patch: { [revision]: "observationVersion", [ended]: "terminal" },
      // Computed fields read the pre-patch snapshot; controllers see the new revision.
      compute: {
        [valid]: expr.and(expr.state(valid), expr.not(expr.state(ended)), expr.not(seen)),
        [pages]: historyPatch,
        [revisions]: revisionPatch,
        [turns]: expr.add(expr.state(turns), expr.lit(1)),
      },
    },
  ];
  for (const fenceReducer of fences) {
    const index = reducers.findIndex(({ when }) => when === fenceReducer.when);
    const participant = reducers[index];
    if (participant) {
      // Both computations see the same pre-event state; a second reducer
      // would violate the program's single writer per event.
      reducers[index] = {
        ...participant,
        patch: { ...participant.patch, ...fenceReducer.patch },
        compute: { ...participant.compute, ...fenceReducer.compute },
      };
    } else {
      reducers.push(fenceReducer);
    }
  }
}

function currentObservation(state: EpisodeState, remaining: Expr, requiresEcho = false): Expr {
  const { epoch, revision, valid, ended } = state;
  const active = expr.and(
    expr.state(valid),
    expr.neq(expr.state(epoch), expr.lit("")),
    expr.neq(expr.state(revision), expr.lit("")),
    expr.not(expr.state(ended)),
    remaining,
  );
  const same = expr.and(
    expr.eq(expr.state(epoch), expr.event("epoch")),
    expr.eq(expr.state(revision), expr.event("observationVersion")),
  );
  if (requiresEcho) {
    return expr.and(active, same);
  }
  // An auxiliary reply may carry only the move. Never accept a partial
  // or conflicting echo as a substitute for the pinned world observation.
  const absent = expr.and(
    expr.eq(expr.event("epoch"), expr.lit(null)),
    expr.eq(expr.event("observationVersion"), expr.lit(null)),
  );
  return expr.and(active, expr.or(absent, same));
}

export type { EpisodePorts, EpisodeState, Operation, WorldEpisode };
export {
  addReducers,
  countStep,
  currentObservation,
  defaultRules,
  fence,
  guard,
  onFailure,
  request,
  revisionHistory,
  terminalFence,
};
