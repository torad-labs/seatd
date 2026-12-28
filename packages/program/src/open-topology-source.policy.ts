import type { Exit, ExtensionPort, Source } from "./program.types.ts";
import { possibleFromIntent } from "./program-checks.policy.ts";
import { isRecord, json } from "./schema.policy.ts";

function recordExitActions(exit: Exit, used: Set<string>): void {
  if (exit.kind === "request") {
    used.add(exit.action);
  } else if (exit.kind === "attach") {
    used.add(exit.port);
  }
  if ("onExit" in exit) {
    for (const cleanup of exit.onExit ?? []) {
      used.add(cleanup.action);
    }
  }
}

function referencedRuleActions(source: Source): Set<string> {
  const used = new Set<string>();
  for (const rule of source.rules) {
    const reducer = source.reducers.find((patch) => patch.when === rule.when);
    for (const exit of possibleFromIntent(rule.intent, reducer, rule.id)) {
      recordExitActions(exit, used);
    }
  }
  return used;
}

function inheritedExtension(
  source: Source,
  grant: ExtensionPort,
  usedActions: ReadonlySet<string>,
): Source["extension"] {
  if (source.extension !== undefined || grant.child.extension === undefined) {
    return source.extension;
  }
  const activePorts = grant.child.extension.ports.filter((port) => usedActions.has(port.id));
  if (activePorts.length === 0) {
    return undefined;
  }
  return { ...grant.child.extension, ports: activePorts };
}

function mergedOpenEffects(
  source: Source,
  grant: ExtensionPort,
  usedActions: ReadonlySet<string>,
): NonNullable<Source["effects"]> {
  const envelopeEffects = grant.child.contract?.effects ?? {};
  const merged: Record<string, NonNullable<Source["effects"]>[string]> = { ...(source.effects ?? {}) };
  for (const actionName of usedActions) {
    const inheritedEffect = envelopeEffects[actionName];
    if (merged[actionName] === undefined && inheritedEffect !== undefined) {
      merged[actionName] = inheritedEffect;
    }
  }
  return merged;
}

function hydrateOpenTopologySource(source: Source, grant: ExtensionPort): Source {
  const usedActions = referencedRuleActions(source);
  const sealedSpecs = (grant.child.specs ?? []).filter((entry) => entry.isSealed === true);
  const extension = inheritedExtension(source, grant, usedActions);
  const realmPolicy = source.realmPolicy ?? grant.realmPolicy ?? grant.child.realmPolicy;
  const limit = source.limit ?? grant.child.contract?.limit;
  return {
    ...source,
    effects: mergedOpenEffects(source, grant, usedActions),
    timeoutMs: source.timeoutMs ?? grant.child.timeoutMs,
    ...(limit !== undefined && { limit }),
    ...(source.caps === undefined && grant.child.caps !== undefined && { caps: grant.child.caps }),
    ...(source.endpoint === undefined &&
      grant.child.endpoint !== undefined && { endpoint: grant.child.endpoint }),
    ...(source.specs === undefined && sealedSpecs.length > 0 && { specs: sealedSpecs }),
    ...(source.policy === undefined && grant.child.policy !== undefined && { policy: grant.child.policy }),
    ...(source.routes === undefined && grant.child.routes !== undefined && { routes: grant.child.routes }),
    ...(extension !== undefined && { extension }),
    ...(realmPolicy !== undefined && { realmPolicy }),
  };
}

function parseSourceCandidate(rawSource: unknown): Source {
  if (!(json(rawSource, new Set()) && isRecord(rawSource))) {
    throw new Error("Expected a data-only open-topology child source");
  }
  return JSON.parse(JSON.stringify(rawSource));
}

export { hydrateOpenTopologySource, parseSourceCandidate };
