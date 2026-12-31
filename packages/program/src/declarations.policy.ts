import { buildSandboxConfinement } from "./agent-prompts.policy.ts";
import { isToken } from "./expr.policy.ts";
import { byKey, compareKey } from "./field-schema.policy.ts";
import type { Capability, Policy, SandboxConfig, Source } from "./program-data.types.ts";
import { SUBPROGRAM_ADAPTER } from "./subprogram-binding.policy.ts";

type Metadata = Omit<Source, "name" | "rules" | "initial" | "reducers" | "caps" | "clusters">;

/** The given name, once it is one a cluster or fragment may use. */
function identity(kind: "cluster" | "fragment", key: unknown): string {
  if (!isToken(key)) {
    throw new Error(`Invalid ${kind} identity: ${String(key)}`);
  }
  return key;
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key: string, field: unknown) => {
    if (field === null || typeof field !== "object" || Array.isArray(field)) {
      return field;
    }
    return Object.fromEntries(Object.entries(field).toSorted(byKey));
  });
}

function register<T>(map: Map<string, T>, kind: string, key: string, value: T): void {
  const existing = map.get(key);
  if (existing === undefined) {
    map.set(key, value);
  } else if (canonical(existing) !== canonical(value)) {
    throw new Error(`Conflicting ${kind}: ${key}`);
  }
}

function union<T>(kind: string, sources: readonly T[], key: (entry: T) => string): T[] {
  const result = new Map<string, T>();
  for (const entry of sources) {
    register(result, kind, key(entry), entry);
  }
  return [...result.values()];
}

function dictionary<T>(
  kind: string,
  sources: readonly (Readonly<Record<string, T>> | undefined)[],
): Record<string, T> {
  const result = new Map<string, T>();
  for (const record of sources) {
    for (const [key, value] of Object.entries(record ?? {})) {
      register(result, kind, key, value);
    }
  }
  return Object.fromEntries(result);
}

function agreement<T>(name: string, values: readonly (T | undefined)[]): T | undefined {
  let selected: T | undefined;
  for (const value of values) {
    if (value !== undefined) {
      if (selected !== undefined && canonical(selected) !== canonical(value)) {
        throw new Error(`Conflicting ${name} declarations`);
      }
      selected = value;
    }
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
    if (part.requiredReceipts !== undefined) {
      if (!Array.isArray(part.requiredReceipts) || part.requiredReceipts.length === 0) {
        throw new Error("Expected nonempty receipt obligations");
      }
      const ids = new Set(
        part.requiredReceipts.map((receipt) => JSON.stringify([receipt.action, receipt.outcome])),
      );
      if (ids.size !== part.requiredReceipts.length) {
        throw new Error("Duplicate mandatory receipt");
      }
    }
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

function mergePolicies(parts: readonly Metadata[]): Pick<Metadata, "policy" | "policies"> {
  const entries: Policy[] = [];
  let hasPlural = false;
  for (const part of parts) {
    if (part.policy !== undefined && part.policies !== undefined) {
      throw new Error("Declare either policy or policies, not both");
    }
    if (part.policies !== undefined) {
      hasPlural = true;
      entries.push(...part.policies);
    } else if (part.policy !== undefined) {
      entries.push(part.policy);
    }
  }
  const merged = union("policy", entries, (entry) => entry.rule);
  if (merged.length === 0) {
    return {};
  }
  if (!hasPlural && merged.length === 1 && merged[0] !== undefined) {
    return { policy: merged[0] };
  }
  return { policies: merged.toSorted((left, right) => compareKey(left.rule, right.rule)) };
}

function constraints(parts: readonly Metadata[]): Metadata {
  const input = agreement(
    "input",
    parts.map((part) => part.input),
  );
  const mode = agreement(
    "execution mode",
    parts.map((part) => part.mode),
  );
  const realmPolicy = agreement(
    "realm policy",
    parts.map((part) => part.realmPolicy),
  );
  const policySelection = mergePolicies(parts);
  const extension = agreement(
    "extension",
    parts.map((part) => part.extension),
  );
  const routes = union(
    "route",
    parts.flatMap((part) => part.routes ?? []),
    (route) => JSON.stringify([route.action, route.forbid === true]),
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
    ...(input !== undefined && { input }),
    ...(mode !== undefined && { mode }),
    ...(realmPolicy !== undefined && { realmPolicy }),
    ...policySelection,
    ...(extension !== undefined && { extension }),
    ...(resources.length > 0 && { resources }),
    ...(routes.length > 0 && { routes }),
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

function applyDefaultSandbox(caps: readonly Capability[], sandbox: SandboxConfig | undefined): Capability[] {
  const confinement = buildSandboxConfinement(sandbox);
  if (confinement === undefined) {
    return [...caps];
  }
  return caps.map((member) => {
    if (
      member.kind === "service" ||
      member.kind === "daemon-stream" ||
      member.kind === "transform-wasm" ||
      (member.kind === "pipe-tool" && member.endpoint.catalog.adapter === SUBPROGRAM_ADAPTER) ||
      member.endpoint.confinement !== undefined
    ) {
      return member;
    }
    return { ...member, endpoint: { ...member.endpoint, confinement } };
  });
}

export { agreement, applyDefaultSandbox, canonical, completion, declarations, dictionary, identity, union };
