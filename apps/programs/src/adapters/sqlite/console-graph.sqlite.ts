import type { ProgramPlan } from "@seatd/program/reactions";
import type { JsonObject } from "@seatd/protocol/json-value.types";

type Intent = ProgramPlan["bank"][string]["intent"];

function edges(intent: Intent): { kind: string; action: string; cap?: string }[] {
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
      return [{ kind, action: intent.action, ...(intent.cap !== undefined && { cap: intent.cap }) }];
    case "stop":
      return [{ kind, action: intent.disposition }];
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

function reactionNode({ id, when, intent }: ProgramPlan["bank"][string]): JsonObject {
  const paths = edges(intent);
  let kind = "subscription";
  if (typeof intent !== "string") {
    ({ kind } = intent);
  }
  const actions = paths.map((path) => path.action);
  const [action] = actions;
  return { id, when, kind, actions, paths, ...(actions.length === 1 && action !== undefined && { action }) };
}

export function graph(plan: ProgramPlan): JsonObject {
  const effects = plan.objective.contract?.effects ?? {};
  const outcomes = Object.fromEntries(
    Object.entries(effects).map(([action, effect]) => [action, Object.keys(effect.outcomes)]),
  );

  const result = Object.values(plan.bank).map(reactionNode);
  for (const { id, when } of Object.values(plan.reducers ?? {})) {
    result.push({ id, when, kind: "reducer" });
  }
  for (const { id, kind, policy, events } of plan.scopes ?? []) {
    result.push({ id, kind, policy, events });
  }
  for (const cap of plan.caps ?? []) {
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
    result.push({
      id,
      kind,
      mode,
      outcomes: byAction,
      actions: [...actions],
      when: id,
      dependsOn: [...(dependsOn ?? [])],
      ...(kind === "service" && {
        capacity: cap.capacity,
        revision: cap.revision,
        service: cap.serviceId ?? id,
      }),
    });
  }
  for (const cluster of plan.clusters ?? []) {
    result.push({
      id: cluster.name,
      kind: "cluster",
      when: cluster.name,
      actions: [...cluster.caps],
      ruleIds: cluster.ruleIds ?? [],
      wires: cluster.wires.map(({ from, to, port }) => ({ from, to, port })),
    });
  }
  return { nodes: result, outcomes };
}
