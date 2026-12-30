import type { Binding, Capability, Effect, Endpoint } from "@seatd/program/program";
import { findSealedActionCollision } from "./boundary.ts";
import type { OrganismBudgetConfig, OrganismChildEnvelope } from "./organism.types.ts";
import { isPositive, isPresent } from "./roles.ts";

const DEFAULT_TIMEOUT_MS = 86_400_000;
const DEFAULT_RESERVE_MS = 5000;
const DEFAULT_MAX_ERAS = 8;
const DEFAULT_PARENT_LIMIT = 128;
const DEFAULT_CHILD_LIMIT = 16;
const DEFAULT_MAX_PROPOSALS = 64;
const DEFAULT_MAX_CHILDREN = 64;
const DEFAULT_MAX_CHILD_ACTIONS = 512;
const DEFAULT_MAX_DEPTH = 2;
const MIN_CHILD_TIMEOUT_MS = 1000;
const CHILD_TIMEOUT_DIVISOR = 4;
const MIN_AVAILABLE_WINDOW_MS = 200;
const MIN_RESERVE_FLOOR_MS = 50;
const RESERVE_DIVISOR = 5;
const MIN_CLAMPED_TIMEOUT_MS = 100;
const HALF_DIVISOR = 2;

interface ResolvedOrganismBudget {
  readonly maxEras: number;
  readonly timeoutMs: number;
  readonly limit: number;
  readonly childTimeoutMs: number;
  readonly reserveMs: number;
  readonly maxProposals: number;
  readonly maxChildren: number;
  readonly maxChildActions: number;
  readonly maxDepth: number;
}

function resolveOrganismBudget(budget?: OrganismBudgetConfig): ResolvedOrganismBudget {
  const timeoutMs = budget?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const reserveMs = budget?.reserveMs ?? DEFAULT_RESERVE_MS;
  const maxEras = budget?.maxEras ?? DEFAULT_MAX_ERAS;
  const limit = budget?.limit ?? DEFAULT_PARENT_LIMIT;
  const maxDepth = budget?.maxDepth ?? DEFAULT_MAX_DEPTH;
  const maxProposals = budget?.maxProposals ?? DEFAULT_MAX_PROPOSALS;
  const maxChildren = budget?.maxChildren ?? DEFAULT_MAX_CHILDREN;
  const maxChildActions = budget?.maxChildActions ?? DEFAULT_MAX_CHILD_ACTIONS;
  const defaultChildTimeout = Math.max(MIN_CHILD_TIMEOUT_MS, Math.floor(timeoutMs / CHILD_TIMEOUT_DIVISOR));
  const childTimeoutMs = budget?.childTimeoutMs ?? defaultChildTimeout;
  const numbers = [
    timeoutMs,
    reserveMs,
    maxEras,
    limit,
    maxDepth,
    maxProposals,
    maxChildren,
    maxChildActions,
    childTimeoutMs,
  ];
  if (!numbers.every(isPositive)) {
    throw new Error("Organism budget fields must be positive integers");
  }
  return {
    maxEras,
    timeoutMs,
    limit,
    childTimeoutMs,
    reserveMs,
    maxProposals,
    maxChildren,
    maxChildActions,
    maxDepth,
  };
}

function sumCapCleanups(caps: readonly Capability[]): number {
  let cleanup = 0;
  for (const cap of caps) {
    if (cap.kind !== "service" && cap.kind !== "daemon-stream") {
      cleanup += cap.endpoint.cleanupMs;
    }
  }
  return cleanup;
}

function clampChildWindow(
  parentDeadline: number,
  caps: readonly Capability[],
  options: { readonly requestedChildTimeoutMs: number; readonly requestedReserveMs: number },
): { readonly timeoutMs: number; readonly reserveMs: number } {
  const cleanup = sumCapCleanups(caps);
  const available = parentDeadline - cleanup;
  if (available < MIN_AVAILABLE_WINDOW_MS) {
    throw new Error(
      `Organism timeoutMs (${parentDeadline}) leaves insufficient room for child cleanupMs (${cleanup})`,
    );
  }
  const reserveFloor = Math.max(MIN_RESERVE_FLOOR_MS, Math.floor(available / RESERVE_DIVISOR));
  const reserveMs = Math.min(options.requestedReserveMs, reserveFloor);
  const timeoutMs = Math.max(
    MIN_CLAMPED_TIMEOUT_MS,
    Math.min(options.requestedChildTimeoutMs, available - reserveMs),
  );
  return { timeoutMs, reserveMs };
}

function withMaskedSealedPaths(endpoint: Endpoint, sealedPaths: readonly string[]): Endpoint {
  if (sealedPaths.length === 0 || endpoint.confinement?.provider !== "isolate") {
    return endpoint;
  }
  const merged = [...new Set([...(endpoint.confinement.deniedPaths ?? []), ...sealedPaths])];
  return {
    ...endpoint,
    confinement: {
      ...endpoint.confinement,
      deniedPaths: merged,
    },
  };
}

function withMaskedBinding(binding: Binding, sealedPaths: readonly string[]): Binding {
  if (sealedPaths.length === 0 || binding.declaration.endpoint === undefined) {
    return binding;
  }
  const maskedEndpoint = withMaskedSealedPaths(binding.declaration.endpoint, sealedPaths);
  if (maskedEndpoint === binding.declaration.endpoint) {
    return binding;
  }
  return {
    ...binding,
    declaration: { ...binding.declaration, endpoint: maskedEndpoint },
  };
}

function rawDeclarationOf(member: Capability | Binding): Capability {
  if ("declaration" in member) {
    return member.declaration;
  }
  return member;
}

function actionsOfCapability(cap: Capability): readonly string[] {
  if (cap.kind === "service") {
    return cap.actions;
  }
  if (cap.kind === "daemon-stream") {
    return [];
  }
  return cap.endpoint.actions;
}

function registerMemberEffects(
  member: Capability | Binding,
  adjustedCap: Capability,
  target: { readonly effects: Record<string, Effect>; readonly allActions: string[] },
): void {
  if ("operations" in member) {
    for (const [bare, op] of Object.entries(member.operations)) {
      const qualified = `${member.id}.${bare}`;
      target.effects[qualified] = {
        cap: member.id,
        input: op.input,
        outcomes: op.outcomes,
        ...(op.retry !== undefined && { retry: op.retry }),
      };
      target.allActions.push(qualified);
    }
    return;
  }
  for (const bare of actionsOfCapability(adjustedCap)) {
    if (isPresent(bare)) {
      const qualified = `${adjustedCap.id}.${bare}`;
      target.effects[qualified] = {
        cap: adjustedCap.id,
        input: { subject: "string" },
        outcomes: { [`${adjustedCap.id}.${bare}.ok`]: {} },
      };
      target.allActions.push(qualified);
    }
  }
}

function extractChildCapsAndEffects(
  envelope: OrganismChildEnvelope,
  options: {
    readonly sealedPaths: readonly string[];
    readonly forbiddenCapIds: ReadonlySet<string>;
    readonly sealedActions: readonly string[];
  },
): {
  readonly caps: readonly Capability[];
  readonly effects: Readonly<Record<string, Effect>>;
  readonly allActions: readonly string[];
} {
  if (envelope.caps.length === 0) {
    throw new Error("Organism childEnvelope requires at least one capability");
  }
  const caps: Capability[] = [];
  const effects: Record<string, Effect> = {};
  const allActions: string[] = [];
  for (const member of envelope.caps) {
    const rawCap = rawDeclarationOf(member);
    if (options.forbiddenCapIds.has(rawCap.id)) {
      throw new Error(`Sealed organism capability "${rawCap.id}" cannot be granted to childEnvelope`);
    }
    let adjustedCap: Capability = rawCap;
    if (rawCap.kind !== "daemon-stream" && rawCap.endpoint !== undefined) {
      adjustedCap = { ...rawCap, endpoint: withMaskedSealedPaths(rawCap.endpoint, options.sealedPaths) };
    }
    const rawActions = actionsOfCapability(adjustedCap);
    const collision = findSealedActionCollision(
      [...rawActions, ...rawActions.map((bare) => `${adjustedCap.id}.${bare}`)],
      options.sealedActions,
    );
    if (collision !== undefined) {
      throw new Error(`Sealed examiner action forbidden in childEnvelope: ${collision}`);
    }
    caps.push(adjustedCap);
    registerMemberEffects(member, adjustedCap, { effects, allActions });
  }
  return { caps, effects, allActions };
}

function computeTopPortBudget(
  budget: ResolvedOrganismBudget,
  requestedLimit: number,
  portCount: number,
): {
  readonly childLimit: number;
  readonly perPortProposals: number;
  readonly perPortChildren: number;
  readonly perPortActions: number;
  readonly effectiveMaxDepth: number;
} {
  const eraSlots = Math.max(portCount, budget.maxEras + 1);
  const perEraActionShare = Math.max(1, Math.floor(budget.maxChildActions / eraSlots));
  const hasNested = budget.maxDepth > 1 && perEraActionShare >= HALF_DIVISOR;
  if (!hasNested) {
    return {
      childLimit: Math.max(1, Math.min(requestedLimit, perEraActionShare)),
      perPortProposals: 0,
      perPortChildren: 0,
      perPortActions: 0,
      effectiveMaxDepth: 1,
    };
  }
  const childLimit = Math.max(1, Math.min(requestedLimit, Math.floor(perEraActionShare / HALF_DIVISOR)));
  const perPortProposals = Math.max(0, Math.floor((budget.maxProposals - eraSlots) / eraSlots));
  const perPortChildren = Math.max(0, Math.floor((budget.maxChildren - eraSlots) / eraSlots));
  const perPortActions = Math.max(0, perEraActionShare - childLimit);
  let effectiveMaxDepth = 1;
  if (perPortProposals >= 1 && perPortChildren >= 1 && perPortActions >= 1) {
    effectiveMaxDepth = budget.maxDepth;
  }
  return { childLimit, perPortProposals, perPortChildren, perPortActions, effectiveMaxDepth };
}

function resolveDefaultActionAndProof(
  envelope: OrganismChildEnvelope,
  effects: Readonly<Record<string, Effect>>,
): { readonly defaultAction: string; readonly defaultProof: string } {
  const defaultAction = envelope.defaultAction ?? Object.keys(effects)[0] ?? "";
  const defaultEffect = effects[defaultAction];
  if (!isPresent(defaultAction) || defaultEffect === undefined) {
    throw new Error(`Organism childEnvelope defaultAction "${defaultAction}" is not in child effects`);
  }
  const defaultProof = envelope.defaultProof ?? Object.keys(defaultEffect.outcomes)[0] ?? "";
  if (!isPresent(defaultProof)) {
    throw new Error("Organism childEnvelope defaultAction has no proof outcome");
  }
  return { defaultAction, defaultProof };
}

export type { ResolvedOrganismBudget };
export {
  clampChildWindow,
  computeTopPortBudget,
  DEFAULT_CHILD_LIMIT,
  extractChildCapsAndEffects,
  resolveDefaultActionAndProof,
  resolveOrganismBudget,
  withMaskedBinding,
  withMaskedSealedPaths,
};
