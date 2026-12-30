import {
  type Capability,
  type CheckObjective,
  type Effect,
  type Extension,
  type ExtensionPort,
  type SpecMonitor,
  spec,
} from "@seatd/program/program";
import type { OrganismChildEnvelope, OrganismConfig } from "./organism.types.ts";
import {
  clampChildWindow,
  computeTopPortBudget,
  DEFAULT_CHILD_LIMIT,
  extractChildCapsAndEffects,
  type ResolvedOrganismBudget,
  resolveDefaultActionAndProof,
} from "./organism-envelope.policy.ts";
import { isPresent } from "./roles.ts";

const MIN_NESTED_TIMEOUT_MS = 200;
const HALF_DIVISOR = 2;

function buildParentConstitutionMonitor(name: string, certifiedOutcome: string): SpecMonitor {
  return spec(`${name}.constitution`, {
    isSealed: true,
    observes: [certifiedOutcome],
    state: {},
    initial: "unverified",
    successStates: ["certified"],
    states: {
      unverified: { kind: "cold", on: { [certifiedOutcome]: "certified" } },
      certified: { kind: "cold", on: { [certifiedOutcome]: "certified" } },
    },
  });
}

function buildChildConstitutionMonitor(name: string, defaultProof: string): SpecMonitor {
  return spec(`${name}.child-envelope`, {
    isSealed: true,
    observes: [defaultProof],
    state: {},
    initial: "active",
    states: {
      active: { kind: "cold", on: { [defaultProof]: "active" } },
    },
  });
}

interface RecursiveObjectiveOptions {
  readonly depthRemaining: number;
  readonly caps: readonly Capability[];
  readonly effects: Readonly<Record<string, Effect>>;
  readonly actions: readonly string[];
  readonly defaultAction: string;
  readonly defaultProof: string;
  readonly specs: readonly SpecMonitor[];
  readonly realmPolicy: OrganismChildEnvelope["realmPolicy"];
  readonly deniedPaths?: readonly string[] | undefined;
  readonly childLimit: number;
  readonly timeoutMs: number;
  readonly reserveMs: number;
  readonly maxProposals: number;
  readonly maxChildren: number;
  readonly maxActions: number;
}

function buildLeafChildObjective(scopeName: string, options: RecursiveObjectiveOptions): CheckObjective {
  return {
    action: options.defaultAction,
    timeoutMs: options.timeoutMs,
    caps: options.caps,
    specs: options.specs,
    ...(options.realmPolicy !== undefined && { realmPolicy: options.realmPolicy }),
    contract: spec({
      scope: scopeName,
      limit: options.childLimit,
      proof: options.defaultProof,
      effects: options.effects,
    }),
  };
}

function computeNestedAllowance(
  nestedDepth: number,
  options: RecursiveObjectiveOptions,
): {
  readonly subProposals: number;
  readonly subChildren: number;
  readonly nestedLimit: number;
  readonly subActions: number;
} {
  const hasDeeper =
    nestedDepth > 1 &&
    options.maxProposals >= HALF_DIVISOR &&
    options.maxChildren >= HALF_DIVISOR &&
    options.maxActions >= HALF_DIVISOR;
  if (!hasDeeper) {
    return {
      subProposals: 0,
      subChildren: 0,
      nestedLimit: Math.max(1, Math.min(options.childLimit, options.maxActions)),
      subActions: 0,
    };
  }
  const nestedLimit = Math.max(
    1,
    Math.min(options.childLimit, Math.floor(options.maxActions / HALF_DIVISOR)),
  );
  return {
    subProposals: Math.max(1, options.maxProposals - 1),
    subChildren: Math.max(1, options.maxChildren - 1),
    nestedLimit,
    subActions: Math.max(1, options.maxActions - nestedLimit),
  };
}

function buildRecursiveChildObjective(name: string, options: RecursiveObjectiveOptions): CheckObjective {
  const scopeName = `${name}.depth${options.depthRemaining}`;
  const canNest =
    options.depthRemaining > 1 &&
    options.maxProposals >= 1 &&
    options.maxChildren >= 1 &&
    options.maxActions >= 1;
  if (!canNest) {
    return buildLeafChildObjective(scopeName, options);
  }
  const nestedWindow = clampChildWindow(options.timeoutMs, options.caps, {
    requestedChildTimeoutMs: Math.max(MIN_NESTED_TIMEOUT_MS, Math.floor(options.timeoutMs / HALF_DIVISOR)),
    requestedReserveMs: options.reserveMs,
  });
  const nestedDepth = options.depthRemaining - 1;
  const sub = computeNestedAllowance(nestedDepth, options);
  const nestedObjective = buildRecursiveChildObjective(name, {
    ...options,
    depthRemaining: nestedDepth,
    childLimit: sub.nestedLimit,
    timeoutMs: nestedWindow.timeoutMs,
    reserveMs: nestedWindow.reserveMs,
    maxProposals: sub.subProposals,
    maxChildren: sub.subChildren,
    maxActions: sub.subActions,
  });
  const nestedPortId = `nestedBranch${nestedDepth}`;
  const nestedPort: ExtensionPort = {
    id: nestedPortId,
    isOpenTopology: true,
    actions: options.actions,
    reserveMs: nestedWindow.reserveMs,
    ...(options.realmPolicy !== undefined && { realmPolicy: options.realmPolicy }),
    ...(options.deniedPaths !== undefined && { deniedPaths: options.deniedPaths }),
    child: nestedObjective,
  };
  return {
    ...buildLeafChildObjective(scopeName, {
      ...options,
      effects: {
        ...options.effects,
        [nestedPortId]: {
          input: { proposal: "string" },
          outcomes: {
            [`${nestedPortId}.done`]: { child: "string" },
            [`${nestedPortId}.refused`]: { reason: "string" },
          },
        },
      },
    }),
    extension: {
      maxProposals: options.maxProposals,
      maxChildren: options.maxChildren,
      maxActions: options.maxActions,
      maxDepth: nestedDepth,
      ports: [nestedPort],
    },
  };
}

function validateSealedPaths(sealedPaths: readonly string[]): readonly string[] | undefined {
  for (const entry of sealedPaths) {
    if (!(isPresent(entry) && entry.startsWith("/"))) {
      throw new Error(`Organism sealedPaths must be non-empty absolute paths: "${entry}"`);
    }
  }
  if (sealedPaths.length === 0) {
    return undefined;
  }
  return [...new Set(sealedPaths)].toSorted();
}

function buildTopExtensionPorts(
  portIds: readonly string[],
  options: {
    readonly allowedActions: readonly string[];
    readonly reserveMs: number;
    readonly realmPolicy: OrganismChildEnvelope["realmPolicy"];
    readonly deniedPaths?: readonly string[] | undefined;
    readonly childObjective: CheckObjective;
  },
): readonly ExtensionPort[] {
  return portIds.map(
    (id): ExtensionPort => ({
      id,
      isOpenTopology: true,
      actions: options.allowedActions,
      reserveMs: options.reserveMs,
      ...(options.realmPolicy !== undefined && { realmPolicy: options.realmPolicy }),
      ...(options.deniedPaths !== undefined && { deniedPaths: options.deniedPaths }),
      child: options.childObjective,
    }),
  );
}

function buildOrganismExtension(
  name: string,
  config: OrganismConfig,
  options: {
    readonly budget: ResolvedOrganismBudget;
    readonly branchPort: string;
    readonly loopCapId: string;
    readonly forbiddenCapIds: ReadonlySet<string>;
    readonly sealedActions: readonly string[];
  },
): Extension {
  const sealedPaths = config.sealedPaths ?? [];
  const deniedPaths = validateSealedPaths(sealedPaths);
  const extracted = extractChildCapsAndEffects(config.childEnvelope, {
    sealedPaths,
    forbiddenCapIds: options.forbiddenCapIds,
    sealedActions: options.sealedActions,
  });
  const allowedActions = config.childEnvelope.actions ?? extracted.allActions;
  if (allowedActions.length === 0) {
    throw new Error("Organism childEnvelope must grant at least one allowed action");
  }
  const { defaultAction, defaultProof } = resolveDefaultActionAndProof(
    config.childEnvelope,
    extracted.effects,
  );
  const portIds = [options.branchPort, options.loopCapId];
  const topWindow = clampChildWindow(options.budget.timeoutMs, extracted.caps, {
    requestedChildTimeoutMs: options.budget.childTimeoutMs,
    requestedReserveMs: options.budget.reserveMs,
  });
  const share = computeTopPortBudget(
    options.budget,
    config.childEnvelope.childLimit ?? DEFAULT_CHILD_LIMIT,
    portIds.length,
  );
  const childObjective = buildRecursiveChildObjective(name, {
    depthRemaining: share.effectiveMaxDepth,
    caps: extracted.caps,
    effects: extracted.effects,
    actions: allowedActions,
    defaultAction,
    defaultProof,
    specs: [buildChildConstitutionMonitor(name, defaultProof), ...(config.childEnvelope.specs ?? [])],
    realmPolicy: config.childEnvelope.realmPolicy,
    deniedPaths,
    childLimit: share.childLimit,
    timeoutMs: topWindow.timeoutMs,
    reserveMs: topWindow.reserveMs,
    maxProposals: share.perPortProposals,
    maxChildren: share.perPortChildren,
    maxActions: share.perPortActions,
  });
  return {
    maxProposals: options.budget.maxProposals,
    maxChildren: options.budget.maxChildren,
    maxActions: options.budget.maxChildActions,
    maxDepth: share.effectiveMaxDepth,
    ports: buildTopExtensionPorts(portIds, {
      allowedActions,
      reserveMs: topWindow.reserveMs,
      realmPolicy: config.childEnvelope.realmPolicy,
      deniedPaths,
      childObjective,
    }),
  };
}

export { buildOrganismExtension, buildParentConstitutionMonitor };
