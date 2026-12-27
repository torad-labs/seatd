import type { Source } from "./program-data.types.ts";

type Metadata = Omit<Source, "name" | "rules" | "initial" | "reducers" | "caps" | "clusters">;

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key: string, item: unknown) => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return item;
    return Object.fromEntries(
      Object.keys(item)
        .toSorted()
        .map((key) => [key, Reflect.get(item, key)]),
    );
  });
}

function register<T>(map: Map<string, T>, kind: string, key: string, value: T): void {
  const existing = map.get(key);
  if (existing === undefined) {
    map.set(key, value);
  } else if (canonical(existing) !== canonical(value)) {
    throw new Error("Conflicting " + kind + ": " + key);
  }
}

function union<T>(kind: string, items: readonly T[], key: (entry: T) => string): T[] {
  const result = new Map<string, T>();
  for (const entry of items) register(result, kind, key(entry), entry);
  return [...result.values()];
}

function dictionary<T>(
  kind: string,
  items: readonly (Readonly<Record<string, T>> | undefined)[],
): Record<string, T> {
  const result = new Map<string, T>();
  for (const record of items)
    for (const [key, value] of Object.entries(record ?? {})) register(result, kind, key, value);
  return Object.fromEntries(result);
}

function agreement<T>(name: string, values: readonly (T | undefined)[]): T | undefined {
  let selected: T | undefined;
  for (const value of values) {
    if (value === undefined) continue;
    if (selected !== undefined && canonical(selected) !== canonical(value))
      throw new Error("Conflicting " + name + " declarations");
    selected = value;
  }
  return selected;
}

/** A member list is a single ordered manifest, never a set of independent optional slots. */
function completion(
  parts: readonly Pick<Metadata, "requiredReceipts" | "members">[],
): Pick<Metadata, "requiredReceipts" | "members"> {
  const members = agreement(
    "members",
    parts.map((part) => part.members),
  );
  for (const part of parts) {
    if (part.requiredReceipts === undefined) continue;
    if (!Array.isArray(part.requiredReceipts) || part.requiredReceipts.length === 0)
      throw new Error("Expected nonempty receipt obligations");
    const ids = new Set(
      part.requiredReceipts.map((receipt) => JSON.stringify([receipt.action, receipt.outcome])),
    );
    if (ids.size !== part.requiredReceipts.length) throw new Error("Duplicate mandatory receipt");
  }
  const receipts = parts.flatMap((part) => part.requiredReceipts ?? []);
  const requiredReceipts = union("receipt", receipts, (receipt) =>
    JSON.stringify([receipt.action, receipt.outcome]),
  );
  return {
    ...(members !== undefined && { members }),
    ...(parts.some((part) => part.requiredReceipts !== undefined) && { requiredReceipts }),
  };
}

function constraints(parts: readonly Metadata[]): Metadata {
  const mode = agreement(
    "execution mode",
    parts.map((part) => part.mode),
  );
  const realmPolicy = agreement(
    "realm policy",
    parts.map((part) => part.realmPolicy),
  );
  const policy = agreement(
    "policy",
    parts.map((part) => part.policy),
  );
  const extension = agreement(
    "extension",
    parts.map((part) => part.extension),
  );
  const resources = union(
    "resource",
    parts.flatMap((part) => part.resources ?? []),
    (resource) => resource.id,
  );
  const requires = union(
    "evidence port",
    parts.flatMap((part) => part.requires ?? []),
    (port) => port.id,
  );
  return {
    ...(mode !== undefined && { mode }),
    ...(realmPolicy && { realmPolicy }),
    ...(policy && { policy }),
    ...(extension && { extension }),
    ...(resources.length > 0 && { resources }),
    ...(requires.length > 0 && { requires }),
  };
}

function declarations(parts: readonly Metadata[]): Metadata {
  const specs = union(
    "monitor",
    parts.flatMap((part) => part.specs ?? []),
    (spec) => spec.name,
  );
  const scopes = union(
    "scope",
    parts.flatMap((part) => part.scopes ?? []),
    (scope) => scope.id,
  );
  const effects = dictionary(
    "effect",
    parts.map((part) => part.effects),
  );
  const emits = dictionary(
    "emission",
    parts.map((part) => part.emits),
  );
  const awakeables = dictionary(
    "awakeable",
    parts.map((part) => part.awakeables),
  );
  const schemas = dictionary(
    "schema",
    parts.map((part) => part.schemas),
  );
  return {
    ...constraints(parts),
    ...completion(parts),
    ...(specs.length > 0 && { specs }),
    ...(scopes.length > 0 && { scopes }),
    ...(Object.keys(effects).length > 0 && { effects }),
    ...(Object.keys(emits).length > 0 && { emits }),
    ...(Object.keys(awakeables).length > 0 && { awakeables }),
    ...(Object.keys(schemas).length > 0 && { schemas }),
  };
}

export { agreement, canonical, completion, declarations, dictionary, union };
