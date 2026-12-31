import { actionsOf } from "./capability-actions.policy.ts";
import type { BindingRule } from "./capability-data.types.ts";
import { compareKey, type Shape } from "./field-schema.policy.ts";
import type { CheckObjective, Endpoint } from "./program-data.types.ts";
import { isRecord, text } from "./schema.policy.ts";

const MAX_RULES = 32;
const MAX_NAME = 256;
const keys = ["on", "issuer", "suite", "label", "translate", "values", "credit"];
const creditKeys = ["via", "role", "policy", "weights"];

function observationName(value: unknown): string {
  if (!text(value) || value.length > MAX_NAME) {
    throw new Error("Expected a bounded observation name");
  }
  return value;
}

function numeric(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error("Expected a finite observation value");
  }
  return value;
}

function mapping<T>(raw: unknown, parse: (value: unknown) => T): Record<string, T> {
  if (!isRecord(raw)) {
    throw new Error("Expected an observation dictionary");
  }
  const ids = Object.keys(raw).toSorted(compareKey);
  if (ids.length === 0 || ids.length > MAX_RULES) {
    throw new Error("Expected a bounded nonempty observation dictionary");
  }
  return Object.fromEntries(ids.map((id) => [observationName(id), parse(raw[id])]));
}

function attribution(raw: unknown): BindingRule["credit"] {
  if (!isRecord(raw) || Object.keys(raw).some((key) => !creditKeys.includes(key))) {
    throw new Error("Invalid observation path");
  }
  const { via, policy } = raw;
  const role = observationName(raw.role);
  if (via !== "operation.decision") {
    throw new Error("Unknown observation path");
  }
  if ((policy === "isolated@1" || policy === "transfer@1") && !Object.hasOwn(raw, "weights")) {
    return { via, role, policy };
  }
  if (policy !== "weighted@1" && policy !== "shared@1") {
    throw new Error("Invalid observation policy or weights");
  }
  const weights = mapping(raw.weights, numeric);
  const list = Object.values(weights);
  const total = list.reduce((sum, weight) => sum + weight, 0);
  if (list.some((weight) => weight < 0) || !Number.isFinite(total) || total <= 0) {
    throw new Error("Invalid observation weights");
  }
  return { via, role, policy, weights };
}

function declaration(value: unknown, owner: string): BindingRule {
  if (!isRecord(value) || Object.keys(value).some((key) => !keys.includes(key)) || value.issuer !== owner) {
    throw new Error("Expected an observation from its bound issuer");
  }
  const translate = mapping(value.translate, observationName);
  const values = mapping(value.values, numeric);
  if (Object.values(translate).some((label) => !Object.hasOwn(values, label))) {
    throw new Error("Missing observation value for a translated label");
  }
  return {
    on: observationName(value.on),
    issuer: owner,
    suite: observationName(value.suite),
    label: observationName(value.label),
    translate,
    values,
    credit: attribution(value.credit),
  };
}

type Effects = Readonly<Record<string, { readonly outcomes: Readonly<Record<string, Shape>> }>>;

function collectEvidenceIssues(
  outcomes: readonly (readonly [string, Shape])[],
  options: {
    readonly required: Readonly<Record<string, "string" | "boolean">>;
    readonly optional: Readonly<Record<string, "string" | "boolean">>;
    readonly isTransfer: boolean;
  },
): string[] {
  const missing = Object.entries(options.required).filter(([field, type]) =>
    outcomes.some(([, shape]) => shape[field] !== type),
  );
  const incompatible = Object.entries(options.optional).filter(([field, type]) =>
    outcomes.some(([, shape]) => shape[field] !== undefined && shape[field] !== type),
  );
  const hasUnpairedPatch =
    !options.isTransfer &&
    outcomes.some(([, shape]) => (shape.applied !== undefined) !== (shape.proposed !== undefined));
  const unpaired: (readonly [string, "string"])[] = [];
  if (hasUnpairedPatch) {
    unpaired.push(["applied", "string"], ["proposed", "string"]);
  }
  return [...new Set([...missing, ...incompatible, ...unpaired].map(([field, type]) => `${field}:${type}`))];
}

function validateEvidence(owner: string, { on, credit }: BindingRule, effects: Effects): void {
  const outcomes = Object.values(effects)
    .flatMap((effect) => Object.entries(effect.outcomes))
    .filter(([event]) => event === on);
  if (outcomes.length === 0) {
    throw new Error(`${owner}: missing observation outcome ${on}`);
  }
  const required: Record<string, "string" | "boolean"> = {
    code: "string",
    subject: "string",
    suite: "string",
  };
  const optional: Record<string, "string" | "boolean"> = {
    split: "string",
    unassisted: "boolean",
    completeContributors: "boolean",
  };
  const isTransfer = credit.policy === "transfer@1";
  if (isTransfer) {
    required.comparison = "string";
  } else {
    optional.applied = "string";
    optional.proposed = "string";
    optional.baselineClean = "boolean";
  }
  if (credit.weights && Object.hasOwn(credit.weights, "$contributor")) {
    required.contributor = "string";
  }
  const unique = collectEvidenceIssues(outcomes, { required, optional, isTransfer });
  if (unique.length > 0) {
    throw new Error(`${owner}.${on}: missing or incompatible evidence: ${unique.join(", ")}`);
  }
}

function bindingRules(owner: string, input: unknown, effects?: Effects): BindingRule[] {
  if (!Array.isArray(input) || input.length > MAX_RULES) {
    throw new Error("Expected bounded binding observations");
  }
  const rules = Array.from(input, (raw: unknown) => declaration(raw, owner));
  if (new Set(rules.map((rule) => rule.label)).size !== rules.length) {
    throw new Error("Duplicate observation channel");
  }
  if (effects) {
    for (const rule of rules) {
      validateEvidence(owner, rule, effects);
    }
  }
  return rules;
}

// The serialized form does not pass through authoring. Recheck each
// descriptor against the independently admitted action set and outcome schema.
function checkObservations(objective: CheckObjective): void {
  const effects = Object.entries(objective.contract?.effects ?? {});
  const labels = new Set<string>();
  const owners = new Set<string>();
  function check(id: string, endpoint: Endpoint, actions: readonly string[]): void {
    if (endpoint.signals === undefined) {
      return;
    }
    if (owners.has(id)) {
      throw new Error("Ambiguous observation issuer");
    }
    owners.add(id);
    const supported = Object.fromEntries(
      effects.filter(
        ([action, effect]) =>
          (effect.cap === undefined || effect.cap === id) &&
          actions.some((name) => action === name || action === `${id}.${name}`),
      ),
    );
    const rules = bindingRules(endpoint.template.id, endpoint.signals, supported);
    for (const rule of rules) {
      if (labels.has(rule.label)) {
        throw new Error(`Conflicting observation channel: ${rule.label}`);
      }
      labels.add(rule.label);
    }
  }
  const { endpoint: root } = objective;
  if (root) {
    check(root.template.id, root, root.actions);
  }
  for (const cap of objective.caps ?? []) {
    if (cap.kind !== "daemon-stream" && cap.endpoint) {
      check(cap.id, cap.endpoint, actionsOf(cap));
    }
  }
}

export { bindingRules, checkObservations };
