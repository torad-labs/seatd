import { declaredPolicies, type ProgramPlan } from "@seatd/program/reactions";
import type { JsonObject } from "@seatd/protocol/json-value.types";

type Intent = ProgramPlan["bank"][string]["intent"];

function edges(intent: Intent): { kind: string; action: string; cap?: string; caller?: true }[] {
  if (typeof intent === "string") {
    return [{ kind: "subscription", action: intent }];
  }
  const { kind } = intent;
  switch (kind) {
    case "match":
      return intent.branches.flatMap((branch) => edges(branch.intent));
    case "choose":
      if ("options" in intent) {
        return Object.values(intent.options).flatMap(edges);
      }
      return [intent.yes, intent.no].flatMap(edges);
    case "request":
      return [
        {
          kind,
          action: intent.action,
          ...(intent.cap !== undefined && { cap: intent.cap }),
          ...(intent.caller && { caller: intent.caller }),
        },
      ];
    case "stop":
      return [{ kind, action: intent.disposition }];
    case "awakeable":
      if (intent.isTimer === true) {
        return edges(intent.onExpire);
      }
      return [{ kind, action: intent.port }];
    default:
      return [{ kind, action: intent.port }];
  }
}

function capabilityActions(cap: NonNullable<ProgramPlan["caps"]>[number]): readonly string[] {
  if (cap.kind === "daemon-stream") {
    return cap.events;
  }
  if (cap.kind === "service") {
    return cap.actions;
  }
  return cap.endpoint.actions;
}

function reactionNode(
  { id, when, intent }: ProgramPlan["bank"][string],
  objective: ProgramPlan["objective"],
): JsonObject {
  const paths = edges(intent);
  let kind = "subscription";
  if (typeof intent !== "string") {
    ({ kind } = intent);
  }
  const actions = paths.map((path) => path.action);
  const [action] = actions;
  const policy = declaredPolicies(objective).find((entry) => entry.rule === id);
  let policyMode: string | undefined;
  if (policy) {
    if (!policy.overrides?.some(({ mode }) => mode !== policy.mode)) {
      policyMode = policy.mode;
    }
  } else if (
    objective.mode === "attended" &&
    typeof intent !== "string" &&
    intent.kind === "choose" &&
    "options" in intent &&
    intent.defaultOption === undefined
  ) {
    policyMode = "human";
  }
  return {
    id,
    when,
    kind,
    actions,
    paths,
    ...(policyMode && { policyMode }),
    ...(actions.length === 1 && action !== undefined && { action }),
  };
}

function capabilityNode(
  cap: NonNullable<ProgramPlan["caps"]>[number],
  effects: Readonly<Record<string, NonNullable<ProgramPlan["objective"]["contract"]>["effects"][string]>>,
  outcomes: Readonly<Record<string, string[]>>,
): JsonObject {
  const { id, kind, mode, dependsOn } = cap;
  const actions = capabilityActions(cap);
  const byAction = Object.fromEntries(
    actions.map((action) => {
      const qualified = outcomes[`${id}.${action}`];
      const bare = effects[action];
      if (bare?.cap !== undefined && bare.cap !== id) {
        return [action, qualified ?? []];
      }
      return [action, qualified ?? outcomes[action] ?? []];
    }),
  );
  return {
    id,
    kind,
    mode,
    outcomes: byAction,
    actions: [...actions],
    dependsOn: [...(dependsOn ?? [])],
    ...(kind === "service" && {
      capacity: cap.capacity,
      revision: cap.revision,
      service: cap.serviceId ?? id,
    }),
  };
}

export function graph(plan: ProgramPlan): JsonObject {
  const effects = plan.objective.contract?.effects ?? {};
  const outcomes = Object.fromEntries(
    Object.entries(effects).map(([action, effect]) => [action, Object.keys(effect.outcomes)]),
  );

  const result = Object.values(plan.bank).map((rule) => reactionNode(rule, plan.objective));
  for (const { id, when } of Object.values(plan.reducers ?? {})) {
    result.push({ id, when, kind: "reducer" });
  }
  for (const { id, kind, policy, events } of plan.scopes ?? []) {
    result.push({ id, kind, policy, events });
  }
  for (const cap of plan.caps ?? []) {
    result.push(capabilityNode(cap, effects, outcomes));
  }
  for (const cluster of plan.clusters ?? []) {
    result.push({
      id: cluster.name,
      kind: "cluster",
      actions: [...cluster.caps],
      ruleIds: cluster.ruleIds ?? [],
      wires: cluster.wires.map(({ from, to, port }) => ({ from, to, port })),
    });
  }
  return { nodes: result, outcomes };
}
