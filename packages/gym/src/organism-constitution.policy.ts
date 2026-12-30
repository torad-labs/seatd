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
import {
  buildChildConstitutionMonitor,
  computeNestedAllowance,
  narrowScopeForNestedDepth,
} from "./organism-nesting.policy.ts";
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

interface RecursiveObjectiveOptions {
  readonly chainDepth: number;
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

function wrapWithNestedPort(
  scopeName: string,
  options: RecursiveObjectiveOptions & {
    readonly nestedDepth: number;
    readonly nestedPort: ExtensionPort;
  },
): CheckObjective {
  const { nestedDepth, nestedPort } = options;
  return {
    ...buildLeafChildObjective(scopeName, {
      ...options,
      effects: {
        ...options.effects,
        [nestedPort.id]: {
          input: { proposal: "string" },
          outcomes: {
            [`${nestedPort.id}.done`]: { child: "string" },
            [`${nestedPort.id}.refused`]: { reason: "string" },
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

function buildRecursiveChildObjective(name: string, options: RecursiveObjectiveOptions): CheckObjective {
  const scopeName = `${name}.depth${options.depthRemaining}`;
  const canNest =
    options.depthRemaining > 1 &&
    options.maxProposals >= 1 &&
    options.maxChildren >= 1 &&
    options.maxActions >= 1;
  let nestedScope: ReturnType<typeof narrowScopeForNestedDepth>;
  if (canNest) {
    nestedScope = narrowScopeForNestedDepth(name, options);
  }
  if (nestedScope === undefined) {
    return buildLeafChildObjective(scopeName, options);
  }
  const nestedWindow = clampChildWindow(options.timeoutMs, nestedScope.caps, {
    requestedChildTimeoutMs: Math.max(MIN_NESTED_TIMEOUT_MS, Math.floor(options.timeoutMs / HALF_DIVISOR)),
    requestedReserveMs: options.reserveMs,
  });
  const nestedDepth = options.depthRemaining - 1;
  const sub = computeNestedAllowance(nestedDepth, options);
  const nestedObjective = buildRecursiveChildObjective(name, {
    ...options,
    ...nestedScope,
    depthRemaining: nestedDepth,
    childLimit: sub.nestedLimit,
    timeoutMs: nestedWindow.timeoutMs,
    reserveMs: nestedWindow.reserveMs,
    maxProposals: sub.subProposals,
    maxChildren: sub.subChildren,
    maxActions: sub.subActions,
  });
  const nestedPort: ExtensionPort = {
    id: `nestedBranch${nestedDepth}`,
    isOpenTopology: true,
    actions: nestedScope.actions,
    reserveMs: nestedWindow.reserveMs,
    ...(options.realmPolicy !== undefined && { realmPolicy: options.realmPolicy }),
    ...(options.deniedPaths !== undefined && { deniedPaths: options.deniedPaths }),
    child: nestedObjective,
  };
  return wrapWithNestedPort(scopeName, { ...options, nestedDepth, nestedPort });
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

function buildInitialChildObjective(
  name: string,
  options: {
    readonly config: OrganismConfig;
    readonly budget: ResolvedOrganismBudget;
    readonly deniedPaths: readonly string[] | undefined;
    readonly extracted: ReturnType<typeof extractChildCapsAndEffects>;
    readonly allowedActions: readonly string[];
    readonly share: ReturnType<typeof computeTopPortBudget>;
    readonly topWindow: ReturnType<typeof clampChildWindow>;
  },
): CheckObjective {
  const { config, deniedPaths, extracted, allowedActions, share, topWindow } = options;
  const { defaultAction, defaultProof } = resolveDefaultActionAndProof(
    config.childEnvelope,
    extracted.effects,
  );
  return buildRecursiveChildObjective(name, {
    chainDepth: 1,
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
  const childObjective = buildInitialChildObjective(name, {
    config,
    budget: options.budget,
    deniedPaths,
    extracted,
    allowedActions,
    share,
    topWindow,
  });
  let topMaxDepth = 1;
  if (childObjective.extension !== undefined) {
    topMaxDepth = share.effectiveMaxDepth;
  }
  return {
    maxProposals: options.budget.maxProposals,
    maxChildren: options.budget.maxChildren,
    maxActions: options.budget.maxChildActions,
    maxDepth: topMaxDepth,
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
