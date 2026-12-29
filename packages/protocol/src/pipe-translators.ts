import type { AdapterCatalog, InterfaceName } from "./pipe-interfaces.types.ts";
import { isInterface, isObject } from "./pipe-interfaces-catalog.ts";
import { isName, isUniqueNames } from "./pipe-interfaces-core.ts";
import type { CapabilitySet, NegotiationResult, TranslatorRequirements } from "./pipe-translators.types.ts";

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
  return [...new Set([...first, ...second])];
}

function mergeTranslatorRequirements(
  base: TranslatorRequirements,
  addon: TranslatorRequirements,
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
    translator: `${base.translator}+${addon.translator}`,
    requiredInterfaces,
    optionalInterfaces,
    requiredActions,
    optionalActions,
  };
}

export { isTranslatorRequirements, mergeTranslatorRequirements, negotiateTranslator };
