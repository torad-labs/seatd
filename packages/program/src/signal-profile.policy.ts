import type { CheckObjective, Endpoint } from "./program-data.types.ts";
import { isRecord, text } from "./schema.policy.ts";
import type { Shape } from "./schema-v2.policy.ts";

// Inert declaration ABI. The runtime can validate a binding and replay the
// enclosing program without loading the optional projection implementation.
type BindingRule = {
  readonly on: string;
  readonly issuer: string;
  readonly suite: string;
  readonly label: string;
  readonly translate: Readonly<Record<string, string>>;
  readonly values: Readonly<Record<string, number>>;
  readonly credit: {
    readonly via: "operation.decision";
    readonly role: string;
    readonly policy: "isolated@1" | "transfer@1" | "shared@1" | "weighted@1";
    readonly weights?: Readonly<Record<string, number>>;
  };
};

const MAX_RULES = 32;
const MAX_NAME = 256;
const keys = ["on", "issuer", "suite", "label", "translate", "values", "credit"];
const creditKeys = ["via", "role", "policy", "weights"];

function name(value: unknown): string {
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
  const ids = Object.keys(raw).toSorted();
  if (ids.length === 0 || ids.length > MAX_RULES) {
    throw new Error("Expected a bounded nonempty observation dictionary");
  }
  return Object.fromEntries(ids.map((id) => [name(id), parse(raw[id])]));
}

function attribution(raw: unknown): BindingRule["credit"] {
  if (!isRecord(raw) || Object.keys(raw).some((key) => !creditKeys.includes(key))) {
    throw new Error("Invalid observation path");
  }
  const { via, policy } = raw;
  const role = name(raw.role);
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
  const total = list.reduce((sum, item) => sum + item, 0);
  if (list.some((item) => item < 0) || !Number.isFinite(total) || total <= 0) {
    throw new Error("Invalid observation weights");
  }
  return { via, role, policy, weights };
}

function declaration(value: unknown, owner: string): BindingRule {
  if (!isRecord(value) || Object.keys(value).some((key) => !keys.includes(key)) || value.issuer !== owner) {
    throw new Error("Expected an observation from its bound issuer");
  }
  const translate = mapping(value.translate, name);
  const values = mapping(value.values, numeric);
  if (Object.values(translate).some((label) => !Object.hasOwn(values, label))) {
    throw new Error("Missing observation value for a translated label");
  }
  return {
    on: name(value.on),
    issuer: owner,
    suite: name(value.suite),
    label: name(value.label),
    translate,
    values,
    credit: attribution(value.credit),
  };
}

type Effects = Readonly<Record<string, { readonly outcomes: Readonly<Record<string, Shape>> }>>;

function bindingRules(owner: string, input: unknown, effects?: Effects): BindingRule[] {
  if (!Array.isArray(input) || input.length > MAX_RULES) {
    throw new Error("Expected bounded binding observations");
  }
  const rules = Array.from(input, (item: unknown) => declaration(item, owner));
  if (new Set(rules.map((rule) => rule.label)).size !== rules.length) {
    throw new Error("Duplicate observation channel");
  }
  if (effects) {
    for (const { on } of rules) {
      const outcomes = Object.values(effects).flatMap((effect) => Object.entries(effect.outcomes))
        .filter(([event]) => event === on);
      if (outcomes.length === 0 || outcomes.some(([, shape]) =>
        ["code", "split", "subject", "suite"].some((field) => shape[field] !== "string")
      )) {
        throw new Error(owner + ": missing or incompatible observation outcome " + on);
      }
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
    const supported = Object.fromEntries(effects.filter(([action, effect]) =>
      (effect.cap === undefined || effect.cap === id) &&
      actions.some((name) => action === name || action === id + "." + name)
    ));
    const rules = bindingRules(endpoint.template.id, endpoint.signals, supported);
    for (const rule of rules) {
      if (labels.has(rule.label)) {
        throw new Error("Conflicting observation channel: " + rule.label);
      }
      labels.add(rule.label);
    }
  }
  const { endpoint } = objective;
  if (endpoint) {
    check(endpoint.template.id, endpoint, endpoint.actions);
  }
  for (const cap of objective.caps ?? []) {
    if (cap.kind !== "daemon-stream" && cap.endpoint) {
      check(cap.id, cap.endpoint, cap.kind === "service" ? cap.actions : cap.endpoint.actions);
    }
  }
}

export { type BindingRule, bindingRules, checkObservations };
