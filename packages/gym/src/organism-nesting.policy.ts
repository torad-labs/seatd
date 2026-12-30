import { type Capability, type Effect, type SpecMonitor, spec } from "@seatd/program/program";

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

interface NestedChildScope {
  readonly chainDepth: number;
  readonly caps: readonly Capability[];
  readonly effects: Readonly<Record<string, Effect>>;
  readonly actions: readonly string[];
  readonly defaultAction: string;
  readonly defaultProof: string;
  readonly specs: readonly SpecMonitor[];
}

function countServiceClients(caps: readonly Capability[]): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const cap of caps) {
    if (cap.kind === "service") {
      const providerId = cap.serviceId ?? cap.id;
      counts.set(providerId, (counts.get(providerId) ?? 0) + 1);
    }
  }
  return counts;
}

function canInheritAtDepth(
  cap: Capability,
  options: { readonly nextChainDepth: number; readonly clientsPerProvider: ReadonlyMap<string, number> },
): boolean {
  if (cap.kind === "service") {
    const providerId = cap.serviceId ?? cap.id;
    const perLevel = options.clientsPerProvider.get(providerId) ?? 1;
    return perLevel * options.nextChainDepth <= cap.capacity;
  }
  if (
    cap.kind !== "daemon-stream" &&
    cap.mode === "exclusive" &&
    cap.endpoint.template.workspace === "shared"
  ) {
    return false;
  }
  return true;
}

function isActionOwnedByCaps(
  actionName: string,
  options: {
    readonly effect: Effect | undefined;
    readonly keptCapIds: ReadonlySet<string>;
    readonly nestedCaps: readonly Capability[];
  },
): boolean {
  if (options.effect?.cap !== undefined) {
    return options.keptCapIds.has(options.effect.cap);
  }
  const dot = actionName.indexOf(".");
  if (dot > 0) {
    return options.keptCapIds.has(actionName.slice(0, dot));
  }
  return options.nestedCaps.some((cap) => {
    if (cap.kind === "service") {
      return cap.actions.includes(actionName);
    }
    if (cap.kind === "daemon-stream") {
      return false;
    }
    return cap.endpoint.actions.includes(actionName);
  });
}

function resolveNestedDefaults(
  name: string,
  options: {
    readonly current: NestedChildScope;
    readonly nestedEffects: Readonly<Record<string, Effect>>;
  },
): {
  readonly defaultAction: string;
  readonly defaultProof: string;
  readonly specs: readonly SpecMonitor[];
} | null {
  const { current, nestedEffects } = options;
  if (Object.hasOwn(nestedEffects, current.defaultAction)) {
    return {
      defaultAction: current.defaultAction,
      defaultProof: current.defaultProof,
      specs: current.specs,
    };
  }
  const [firstEntry] = Object.entries(nestedEffects);
  if (firstEntry === undefined) {
    return null;
  }
  const [defaultAction, firstEffect] = firstEntry;
  const [defaultProof = ""] = Object.keys(firstEffect.outcomes);
  if (defaultAction.length === 0 || defaultProof.length === 0) {
    return null;
  }
  const envelopeSpecName = `${name}.child-envelope`;
  const monitor = buildChildConstitutionMonitor(name, defaultProof);
  const specs = current.specs.map((entry) => {
    if (entry.name === envelopeSpecName) {
      return monitor;
    }
    return entry;
  });
  return { defaultAction, defaultProof, specs };
}

function narrowScopeForNestedDepth(name: string, current: NestedChildScope): NestedChildScope | undefined {
  const nextChainDepth = current.chainDepth + 1;
  const clientsPerProvider = countServiceClients(current.caps);
  const nestedCaps = current.caps.filter((cap) =>
    canInheritAtDepth(cap, { nextChainDepth, clientsPerProvider }),
  );
  if (nestedCaps.length === 0) {
    return undefined;
  }
  const keptCapIds = new Set(nestedCaps.map((cap) => cap.id));
  const nestedEffects: Record<string, Effect> = {};
  for (const [actionKey, effect] of Object.entries(current.effects)) {
    if (isActionOwnedByCaps(actionKey, { effect, keptCapIds, nestedCaps })) {
      nestedEffects[actionKey] = effect;
    }
  }
  const nestedActions = current.actions.filter(
    (actionName) =>
      Object.hasOwn(nestedEffects, actionName) ||
      isActionOwnedByCaps(actionName, {
        effect: current.effects[actionName],
        keptCapIds,
        nestedCaps,
      }),
  );
  if (nestedActions.length === 0 || Object.keys(nestedEffects).length === 0) {
    return undefined;
  }
  const defaults = resolveNestedDefaults(name, { current, nestedEffects });
  if (defaults === null) {
    return undefined;
  }
  return {
    chainDepth: nextChainDepth,
    caps: nestedCaps,
    effects: nestedEffects,
    actions: nestedActions,
    defaultAction: defaults.defaultAction,
    defaultProof: defaults.defaultProof,
    specs: defaults.specs,
  };
}

const HALF_DIVISOR = 2;

function computeNestedAllowance(
  nestedDepth: number,
  options: {
    readonly childLimit: number;
    readonly maxProposals: number;
    readonly maxChildren: number;
    readonly maxActions: number;
  },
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

export type { NestedChildScope };
export { buildChildConstitutionMonitor, computeNestedAllowance, narrowScopeForNestedDepth };
