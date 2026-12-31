import type { Capability, CheckObjective, Endpoint, Exit, ExtensionPort, Source } from "./program.types.ts";
import { possibleFromIntent, withExpiryRoutes } from "./program-checks.policy.ts";
import { isRecord, json } from "./schema.policy.ts";
import {
  isSubprogramCapability,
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

const operationsByName: ReadonlyMap<string, SubprogramOperations[keyof SubprogramOperations]> = new Map(
  Object.entries(SUBPROGRAM_OPERATIONS),
);

function isSubprogramReferenced(
  capId: string,
  usedActions: ReadonlySet<string>,
  subprogramCount: number,
): boolean {
  return [...operationsByName.keys()].some(
    (name) => usedActions.has(`${capId}.${name}`) || (subprogramCount === 1 && usedActions.has(name)),
  );
}

// Only implicit organism masks travel with an otherwise unconfined binding.
// An explicitly sandboxed grant must still be supplied and verified as authored.
function maskedEndpoint(endpoint: Endpoint, grant: CheckObjective, id: string): Endpoint {
  const member = grant.caps?.find((candidate) => candidate.id === id);
  let expected = grant.endpoint;
  if (member?.kind === "pipe-tool" || member?.kind === "pipe-agent") {
    expected = member.endpoint;
  }
  const mask = expected?.confinement;
  if (endpoint.confinement === undefined && mask?.provider === "isolate" && mask.profile === "sealed-paths") {
    return { ...endpoint, confinement: mask };
  }
  return endpoint;
}

function inheritAutoSealedConfinement<T extends Pick<Source, "caps" | "endpoint">>(
  value: T,
  grant: CheckObjective,
): T {
  const caps = value.caps?.map((member) => {
    if (member.kind === "pipe-tool" || member.kind === "pipe-agent") {
      return { ...member, endpoint: maskedEndpoint(member.endpoint, grant, member.id) };
    }
    return member;
  });
  return {
    ...value,
    ...(caps !== undefined && { caps }),
    ...(value.endpoint && { endpoint: maskedEndpoint(value.endpoint, grant, value.endpoint.template.id) }),
  };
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

function subprogramEffectFor(
  actionName: string,
  activeCaps: readonly Capability[] | undefined,
): NonNullable<Source["effects"]>[string] | undefined {
  const subCaps = (activeCaps ?? []).filter(isSubprogramCapability);
  const dot = actionName.indexOf(".");
  if (dot > 0) {
    const capId = actionName.slice(0, dot);
    const op = operationsByName.get(actionName.slice(dot + 1));
    if (op !== undefined && subCaps.some((cap) => cap.id === capId)) {
      return { cap: capId, input: op.input, outcomes: op.outcomes };
    }
  }
  const [sole] = subCaps;
  const bareOp = operationsByName.get(actionName);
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

function mergedOpenSpecs(
  sourceSpecs: Source["specs"],
  sealedSpecs: readonly NonNullable<Source["specs"]>[number][],
): Source["specs"] {
  if (sealedSpecs.length === 0) {
    return sourceSpecs;
  }
  if (sourceSpecs === undefined) {
    return sealedSpecs;
  }
  if (sourceSpecs.length === 0) {
    return sourceSpecs;
  }
  const existing = new Set(sourceSpecs.map((entry) => entry.name));
  const inherited = sealedSpecs.filter((entry) => !existing.has(entry.name));
  return [...inherited, ...sourceSpecs];
}

function hydrateOpenTopologySource(raw: Source, grant: ExtensionPort): Source {
  const source = inheritAutoSealedConfinement(raw, grant.child);
  const usedActions = referencedRuleActions(source);
  const activeCaps = effectiveCapsOf(source, grant, usedActions);
  const sealedSpecs = (grant.child.specs ?? []).filter((entry) => entry.isSealed === true);
  const specs = mergedOpenSpecs(source.specs, sealedSpecs);
  const extension = inheritedExtension(source, grant, { usedActions, activeCaps });
  const realmPolicy = source.realmPolicy ?? grant.realmPolicy ?? grant.child.realmPolicy;
  const limit = source.limit ?? grant.child.contract?.limit;
  const hasSourcePolicy = source.policy !== undefined || source.policies !== undefined;
  return {
    ...source,
    effects: mergedOpenEffects(source, grant, { usedActions, activeCaps }),
    timeoutMs: source.timeoutMs ?? grant.child.timeoutMs,
    ...(limit !== undefined && { limit }),
    ...(activeCaps !== undefined && { caps: activeCaps }),
    ...(source.endpoint === undefined &&
      grant.child.endpoint !== undefined && { endpoint: grant.child.endpoint }),
    ...(specs !== undefined && specs.length > 0 && { specs }),
    ...(!hasSourcePolicy && grant.child.policy !== undefined && { policy: grant.child.policy }),
    ...(!hasSourcePolicy && grant.child.policies !== undefined && { policies: grant.child.policies }),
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

export { hydrateOpenTopologySource, inheritAutoSealedConfinement, mergedOpenSpecs, parseSourceCandidate };
