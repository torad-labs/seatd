import type { Rule, SignalRecipient, SignalRecordValue } from "./signals.types.ts";

type Exclusion = Extract<SignalRecordValue, { kind: "exclusion" }>;

function exclusion(reason: string): Exclusion {
  return { kind: "exclusion", reason };
}

function recipients(
  credit: Rule["credit"],
  edges: readonly SignalRecipient[],
): readonly SignalRecipient[] | Exclusion {
  const unique = new Map<string, SignalRecipient>();
  for (const { id, actor, role, checkpoint, path, mode } of edges) {
    if (mode !== "model" || actor !== role || actor === "host" || actor === "rule") {
      return exclusion("not-model-owned");
    }
    if (id.trim() === "" || actor.trim() === "" || checkpoint.trim() === "" || role !== credit.role) {
      return exclusion("ineligible-decision");
    }
    const prior = unique.get(id);
    if (prior && (prior.actor !== actor || prior.checkpoint !== checkpoint)) {
      return exclusion("conflicting-decision");
    }
    if (!prior || path === "subject") {
      unique.set(id, { id, actor, role, checkpoint, mode, ...(path !== undefined && { path }) });
    }
  }
  return contributors(credit, unique);
}

function contributors(
  credit: Rule["credit"],
  unique: ReadonlyMap<string, SignalRecipient>,
): readonly SignalRecipient[] | Exclusion {
  if (unique.size === 0) {
    return exclusion("missing-decision");
  }
  const { weights } = credit;
  if (weights) {
    const required = Object.keys(weights);
    const ids = new Set([...unique.values()].map((recipient) => weightKey(weights, recipient)));
    if (required.length !== unique.size || required.some((id) => !ids.has(id))) {
      return exclusion("incomplete-contributors");
    }
  } else if (unique.size !== 1) {
    return exclusion("not-isolated");
  }
  return [...unique.values()].toSorted((a, b) => Number(a.id > b.id) - Number(a.id < b.id));
}

// Symbolic paths resolve from authenticated causal edges before dispatch
// identities are known to the author. Exact decision IDs remain valid pins.
function weightKey(weights: Readonly<Record<string, number>>, recipient: SignalRecipient): string {
  if (recipient.path !== undefined && Object.hasOwn(weights, `$${recipient.path}`)) {
    return `$${recipient.path}`;
  }
  return recipient.id;
}

export { exclusion, recipients, weightKey };
