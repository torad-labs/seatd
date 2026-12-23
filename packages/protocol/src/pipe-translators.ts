import type { AdapterCatalog, InterfaceName } from "./pipe-interfaces.types.ts";
import { isAdapterCatalog, isAdapterFact, isInterface, isObject } from "./pipe-interfaces-catalog.ts";
import { isName } from "./pipe-interfaces-core.ts";
import type {
  CapabilitySet,
  NegotiationResult,
  TranslatorRequirements,
  TranslatorStreamEvent,
} from "./pipe-translators.types.ts";

function isUniqueNames(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every(isName) && new Set(value).size === value.length;
}

function isUniqueInterfaces(value: unknown): value is readonly InterfaceName[] {
  return isUniqueNames(value) && value.every(isInterface);
}

function hasOverlap(first: readonly string[], second: readonly string[]): boolean {
  const seen = new Set(first);
  return second.some((entry) => seen.has(entry));
}

function isTranslatorRequirements(value: unknown): value is TranslatorRequirements {
  if (
    !(
      isObject(value) &&
      isName(value.translator) &&
      isUniqueInterfaces(value.requiredInterfaces) &&
      isUniqueInterfaces(value.optionalInterfaces) &&
      isUniqueNames(value.requiredActions) &&
      isUniqueNames(value.optionalActions)
    )
  ) {
    return false;
  }
  return !(
    hasOverlap(value.requiredInterfaces, value.optionalInterfaces) ||
    hasOverlap(value.requiredActions, value.optionalActions)
  );
}

function missingReasonOf(translator: string, adapter: string, missing: CapabilitySet): string {
  const parts: string[] = [];
  if (missing.interfaces.length > 0) {
    parts.push(`missing interfaces: ${missing.interfaces.join(", ")}`);
  }
  if (missing.actions.length > 0) {
    parts.push(`missing actions: ${missing.actions.join(", ")}`);
  }
  return `translator ${translator} refused by adapter ${adapter} (${parts.join("; ")})`;
}

function partitionOptional(
  catalog: AdapterCatalog,
  requirements: TranslatorRequirements,
  offeredInterfaces: ReadonlySet<InterfaceName>,
): { readonly available: CapabilitySet; readonly unavailable: CapabilitySet } {
  const availableOptionalInterfaces = requirements.optionalInterfaces.filter((name) =>
    offeredInterfaces.has(name),
  );
  const unavailableInterfaces = requirements.optionalInterfaces.filter(
    (name) => !offeredInterfaces.has(name),
  );
  const availableOptionalActions = requirements.optionalActions.filter((name) =>
    Object.hasOwn(catalog.actions, name),
  );
  const unavailableActions = requirements.optionalActions.filter(
    (name) => !Object.hasOwn(catalog.actions, name),
  );
  return {
    available: {
      interfaces: [...requirements.requiredInterfaces, ...availableOptionalInterfaces],
      actions: [...requirements.requiredActions, ...availableOptionalActions],
    },
    unavailable: {
      interfaces: unavailableInterfaces,
      actions: unavailableActions,
    },
  };
}

function negotiateTranslator(
  catalog: AdapterCatalog,
  requirements: TranslatorRequirements,
): NegotiationResult {
  if (!isAdapterCatalog(catalog)) {
    return {
      ok: false,
      translator: requirements.translator,
      adapter: "",
      revision: "",
      missing: {
        interfaces: [...requirements.requiredInterfaces],
        actions: [...requirements.requiredActions],
      },
      reason: "invalid adapter catalog",
    };
  }
  if (!isTranslatorRequirements(requirements)) {
    return {
      ok: false,
      translator: "",
      adapter: catalog.adapter,
      revision: catalog.revision,
      missing: { interfaces: [], actions: [] },
      reason: "invalid translator requirements",
    };
  }
  const offeredInterfaces = new Set<InterfaceName>(catalog.interfaces);
  const missingInterfaces = requirements.requiredInterfaces.filter((name) => !offeredInterfaces.has(name));
  const missingActions = requirements.requiredActions.filter((name) => !Object.hasOwn(catalog.actions, name));
  if (missingInterfaces.length > 0 || missingActions.length > 0) {
    const missing: CapabilitySet = { interfaces: missingInterfaces, actions: missingActions };
    return {
      ok: false,
      translator: requirements.translator,
      adapter: catalog.adapter,
      revision: catalog.revision,
      missing,
      reason: missingReasonOf(requirements.translator, catalog.adapter, missing),
    };
  }
  const { available, unavailable } = partitionOptional(catalog, requirements, offeredInterfaces);
  return {
    ok: true,
    translator: requirements.translator,
    adapter: catalog.adapter,
    revision: catalog.revision,
    available,
    unavailable,
  };
}

function uniqueNames<T extends string>(first: readonly T[], second: readonly T[]): T[] {
  const result: T[] = [];
  const seen = new Set<T>();
  for (const name of [...first, ...second]) {
    if (!seen.has(name)) {
      seen.add(name);
      result.push(name);
    }
  }
  return result;
}

function mergeTranslatorRequirements(
  base: TranslatorRequirements,
  addon: TranslatorRequirements,
  name?: string,
): TranslatorRequirements {
  const requiredInterfaces = uniqueNames(base.requiredInterfaces, addon.requiredInterfaces);
  const requiredInterfaceSet = new Set<InterfaceName>(requiredInterfaces);
  const optionalInterfaces = uniqueNames(base.optionalInterfaces, addon.optionalInterfaces).filter(
    (entry) => !requiredInterfaceSet.has(entry),
  );
  const requiredActions = uniqueNames(base.requiredActions, addon.requiredActions);
  const requiredActionSet = new Set<string>(requiredActions);
  const optionalActions = uniqueNames(base.optionalActions, addon.optionalActions).filter(
    (entry) => !requiredActionSet.has(entry),
  );
  return {
    translator: name ?? `${base.translator}+${addon.translator}`,
    requiredInterfaces,
    optionalInterfaces,
    requiredActions,
    optionalActions,
  };
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isEnvelopeBase(value: unknown): value is Readonly<Record<string, unknown>> {
  return (
    isObject(value) &&
    isNonNegativeInt(value.child) &&
    isNonNegativeInt(value.seq) &&
    isNonNegativeInt(value.at)
  );
}

const BASE64_PATTERN =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/][AQgw]==|[A-Za-z0-9+/]{2}[AEIMQUYcgkosw048]=)?$/u;

function isValidOutputPayload(value: Readonly<Record<string, unknown>>): boolean {
  const hasText = typeof value.text === "string";
  const hasBase64 =
    typeof value.base64 === "string" && value.base64.length > 0 && BASE64_PATTERN.test(value.base64);
  if (hasText === hasBase64) {
    return false;
  }
  if (value.text !== undefined && !hasText) {
    return false;
  }
  if (value.base64 !== undefined && !hasBase64) {
    return false;
  }
  return value.isPartial === undefined || typeof value.isPartial === "boolean";
}

function isTranslatorStreamEvent(value: unknown): value is TranslatorStreamEvent {
  if (!isEnvelopeBase(value)) {
    return false;
  }
  switch (value.kind) {
    case "output":
      return (value.descriptor === "stdout" || value.descriptor === "stderr") && isValidOutputPayload(value);
    case "fact":
      return isAdapterFact(value.fact);
    case "outcome":
      return isObject(value.receipt) && isName(value.receipt.id) && isName(value.receipt.sender);
    case "process":
      return (value.event === "started" || value.event === "exited") && isNonNegativeInt(value.pid);
    case "action":
      return isName(value.actionId) && isName(value.action) && isName(value.sender) && isObject(value.args);
    case "catalog":
      return isAdapterCatalog(value.catalog);
    case "gap":
      return isName(value.reason) && (value.detail === undefined || typeof value.detail === "string");
    case "closed":
      return typeof value.isComplete === "boolean";
    default:
      return false;
  }
}

export {
  isTranslatorRequirements,
  isTranslatorStreamEvent,
  mergeTranslatorRequirements,
  negotiateTranslator,
};
