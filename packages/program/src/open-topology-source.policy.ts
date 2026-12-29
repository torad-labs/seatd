import type { Capability, Exit, ExtensionPort, Source } from "./program.types.ts";
import { possibleFromIntent, withExpiryRoutes } from "./program-checks.policy.ts";
import { isRecord, json } from "./schema.policy.ts";
import {
  SUBPROGRAM_ADAPTER,
  SUBPROGRAM_OPERATIONS,
  type SubprogramOperations,
} from "./subprogram-binding.policy.ts";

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
    for (const exit of possibleFromIntent(rule.intent, reducer, rule.id).flatMap(withExpiryRoutes)) {
      recordExitActions(exit, used);
    }
  }
  return used;
}

function isSubprogramCapability(cap: Capability): boolean {
  return cap.kind === "pipe-tool" && cap.endpoint.catalog.adapter === SUBPROGRAM_ADAPTER;
}

function isSubprogramReferenced(
  capId: string,
  usedActions: ReadonlySet<string>,
  subprogramCount: number,
): boolean {
  const hasQualified =
    usedActions.has(`${capId}.run`) ||
    usedActions.has(`${capId}.spawnLoop`) ||
    usedActions.has(`${capId}.cancelLoop`);
  if (hasQualified) {
    return true;
  }
  return (
    subprogramCount === 1 &&
    (usedActions.has("run") || usedActions.has("spawnLoop") || usedActions.has("cancelLoop"))
  );
}

function effectiveCapsOf(
  source: Source,
  grant: ExtensionPort,
  usedActions: ReadonlySet<string>,
): readonly Capability[] | undefined {
  if (source.caps !== undefined) {
    return source.caps;
  }
  if (grant.child.caps === undefined) {
    return undefined;
  }
  const subprogramCount = grant.child.caps.filter(isSubprogramCapability).length;
  return grant.child.caps.filter(
    (cap) => !isSubprogramCapability(cap) || isSubprogramReferenced(cap.id, usedActions, subprogramCount),
  );
}

interface OpenSourceUsageOptions {
  readonly usedActions: ReadonlySet<string>;
  readonly activeCaps: readonly Capability[] | undefined;
}

function inheritedExtension(
  source: Source,
  grant: ExtensionPort,
  options: OpenSourceUsageOptions,
): Source["extension"] {
  if (source.extension !== undefined || grant.child.extension === undefined) {
    return source.extension;
  }
  const activeSubprograms = new Set(
    (options.activeCaps ?? []).filter(isSubprogramCapability).map((cap) => cap.id),
  );
  const activePorts = grant.child.extension.ports.filter(
    (port) => options.usedActions.has(port.id) || activeSubprograms.has(port.id),
  );
  if (activePorts.length === 0) {
    return undefined;
  }
  return { ...grant.child.extension, ports: activePorts };
}

function subprogramOpOf(name: string): SubprogramOperations[keyof SubprogramOperations] | undefined {
  if (name === "run") {
    return SUBPROGRAM_OPERATIONS.run;
  }
  if (name === "spawnLoop") {
    return SUBPROGRAM_OPERATIONS.spawnLoop;
  }
  if (name === "cancelLoop") {
    return SUBPROGRAM_OPERATIONS.cancelLoop;
  }
  return undefined;
}

function subprogramEffectFor(
  actionName: string,
  activeCaps: readonly Capability[] | undefined,
): NonNullable<Source["effects"]>[string] | undefined {
  const subCaps = (activeCaps ?? []).filter(isSubprogramCapability);
  const dot = actionName.indexOf(".");
  if (dot > 0) {
    const capId = actionName.slice(0, dot);
    const op = subprogramOpOf(actionName.slice(dot + 1));
    if (op !== undefined && subCaps.some((cap) => cap.id === capId)) {
      return { cap: capId, input: op.input, outcomes: op.outcomes };
    }
  }
  const [sole] = subCaps;
  const bareOp = subprogramOpOf(actionName);
  if (subCaps.length === 1 && sole !== undefined && bareOp !== undefined) {
    return { cap: sole.id, input: bareOp.input, outcomes: bareOp.outcomes };
  }
  return undefined;
}

function mergedOpenEffects(
  source: Source,
  grant: ExtensionPort,
  options: OpenSourceUsageOptions,
): NonNullable<Source["effects"]> {
  const envelopeEffects = grant.child.contract?.effects ?? {};
  const merged: Record<string, NonNullable<Source["effects"]>[string]> = { ...(source.effects ?? {}) };
  for (const actionName of options.usedActions) {
    const inheritedEffect =
      envelopeEffects[actionName] ?? subprogramEffectFor(actionName, options.activeCaps);
    if (merged[actionName] === undefined && inheritedEffect !== undefined) {
      merged[actionName] = inheritedEffect;
    }
  }
  return merged;
}

function hydrateOpenTopologySource(source: Source, grant: ExtensionPort): Source {
  const usedActions = referencedRuleActions(source);
  const activeCaps = effectiveCapsOf(source, grant, usedActions);
  const sealedSpecs = (grant.child.specs ?? []).filter((entry) => entry.isSealed === true);
  const extension = inheritedExtension(source, grant, { usedActions, activeCaps });
  const realmPolicy = source.realmPolicy ?? grant.realmPolicy ?? grant.child.realmPolicy;
  const limit = source.limit ?? grant.child.contract?.limit;
  return {
    ...source,
    effects: mergedOpenEffects(source, grant, { usedActions, activeCaps }),
    timeoutMs: source.timeoutMs ?? grant.child.timeoutMs,
    ...(limit !== undefined && { limit }),
    ...(activeCaps !== undefined && { caps: activeCaps }),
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
