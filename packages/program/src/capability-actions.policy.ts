import type { Capability } from "./capability-data.types.ts";
import type { CheckObjective } from "./program-data.types.ts";

/** The actions a capability offers: a service's own narrowed list, else its endpoint's. A stream offers none. */
function actionsOf(cap: Capability): readonly string[] {
  if (cap.kind === "service") {
    return cap.actions;
  }
  if (cap.kind === "daemon-stream") {
    return [];
  }
  return cap.endpoint.actions;
}

function providerLostOwner(
  actionName: string,
  effectCap: string | undefined,
  caps: readonly Capability[],
): Capability | undefined {
  if (effectCap !== undefined) {
    return caps.find((candidate) => candidate.id === effectCap);
  }
  if (actionName.includes(".")) {
    return caps
      .filter((candidate) => {
        if (!actionName.startsWith(`${candidate.id}.`)) {
          return false;
        }
        const bare = actionName.slice(candidate.id.length + 1);
        const actions = actionsOf(candidate);
        return actions.includes(bare) || actions.includes(actionName);
      })
      .toSorted((left, right) => left.id.length - right.id.length)[0];
  }
  const matches = caps.filter((candidate) => actionsOf(candidate).includes(actionName));
  if (matches.length === 1) {
    return matches[0];
  }
  return undefined;
}

function checkProviderLostOwnership(
  objective: CheckObjective,
  caps: readonly Capability[] | undefined,
): void {
  for (const [name, effect] of Object.entries(objective.contract?.effects ?? {})) {
    if (effect.onProviderLost !== undefined) {
      if (caps === undefined) {
        throw new Error(`${name}: onProviderLost requires a cap.service capability`);
      }
      const owner = providerLostOwner(name, effect.cap, caps);
      if (owner === undefined || owner.kind !== "service") {
        throw new Error(`${name}: onProviderLost is only supported on cap.service actions`);
      }
    }
  }
}

export { actionsOf, checkProviderLostOwnership };
