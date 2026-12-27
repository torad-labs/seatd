import { worklist } from "./batch.policy.ts";
import { type SchemaRegistry, validateSchemaRegistry, validateShape } from "./field-schema.policy.ts";
import { maximum, name, record } from "./program-checks.policy.ts";
import { type Contract, MAX_REQUESTS, type Shape } from "./program-data.types.ts";
import { sameShape } from "./schema-match.policy.ts";

function registerPorts(
  ports: Readonly<Record<string, Shape>> | undefined,
  events: Map<string, Shape>,
  options: { readonly kind: string; readonly registry: SchemaRegistry },
): void {
  if (ports === undefined) {
    return;
  }
  record(ports);
  for (const [port, shape] of Object.entries(ports)) {
    if (events.has(port) || port.startsWith("check.")) {
      throw new Error(`${port}: ambiguous or reserved ${options.kind} port`);
    }
    validateShape(shape, options.registry);
    events.set(port, shape);
  }
}

function declaredProofs(spec: Contract): Set<string> {
  const { proof } = spec;
  name(proof);
  const { proofAlternatives = [] } = spec;
  if (!Array.isArray(proofAlternatives) || proofAlternatives.length >= maximum) {
    throw new Error("Expected bounded proof alternatives");
  }
  const proofs = new Set([proof]);
  for (const event of proofAlternatives) {
    name(event);
    if (proofs.has(event)) {
      throw new Error(`${event}: duplicate proof`);
    }
    proofs.add(event);
  }
  return proofs;
}

function validateReceipts(spec: Contract): void {
  const { effects } = spec;
  if (spec.requiredReceipts !== undefined) {
    if (
      !(Array.isArray(spec.requiredReceipts) && spec.requiredReceipts.length > 0) ||
      spec.requiredReceipts.length > maximum
    ) {
      throw new Error("Expected bounded required receipts");
    }
    const seen = new Set<string>();
    for (const receipt of spec.requiredReceipts) {
      record(receipt);
      const { action, outcome } = receipt;
      name(action);
      name(outcome);
      const key = JSON.stringify([action, outcome]);
      if (
        Object.keys(receipt).length !== 2 ||
        seen.has(key) ||
        !Object.hasOwn(effects[action]?.outcomes ?? {}, outcome)
      ) {
        throw new Error(`${action}: duplicate or undeclared mandatory receipt ${outcome}`);
      }
      seen.add(key);
    }
  }
}

function vocabulary(spec: Contract, extraSchemas?: SchemaRegistry): Map<string, Shape> {
  const { scope, effects, limit, emits, awakeables } = spec;
  name(scope);
  const proofs = declaredProofs(spec);
  record(effects);
  if (spec.members !== undefined) {
    worklist(spec.members);
  }
  validateReceipts(spec);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_REQUESTS) {
    throw new Error("Expected finite request budget");
  }
  const registry = validateSchemaRegistry({ ...spec.schemas, ...extraSchemas });
  const events = new Map<string, Shape>([["program.started", { subject: "string" }]]);
  for (const [action, effect] of Object.entries(effects)) {
    validateShape(effect.input, registry);
    record(effect.outcomes);
    if (Object.keys(effect.outcomes).length === 0) {
      throw new Error(`${action}: no outcomes`);
    }
    for (const [event, shape] of Object.entries(effect.outcomes)) {
      const previous = events.get(event);
      if (
        (previous && (event === "program.started" || proofs.has(event) || !sameShape(previous, shape))) ||
        event.startsWith("check.")
      ) {
        throw new Error(`${action}: ambiguous or reserved outcome ${event}`);
      }
      validateShape(shape, registry);
      events.set(event, shape);
    }
  }
  registerPorts(emits, events, { kind: "emit", registry });
  registerPorts(awakeables, events, { kind: "awakeable", registry });
  if ([...proofs].some((event) => !events.has(event) || event === "program.started")) {
    throw new Error("Expected an independently produced proof");
  }
  return events;
}

export { vocabulary };
