import { worklist } from "./batch.policy.ts";
import { validateExpr } from "./expr.policy.ts";
import { type SchemaRegistry, validateSchemaRegistry, validateShape } from "./field-schema.policy.ts";
import {
  type ActionRetrySpec,
  type Contract,
  type Effect,
  MAX_REQUESTS,
  type Shape,
} from "./program-data.types.ts";
import { MAX_PROGRAM_FIELDS, requireBoundedRecord, requireToken } from "./program-input-checks.policy.ts";
import { matchesShape, sameShape } from "./schema-match.policy.ts";

function registerPorts(
  ports: Readonly<Record<string, Shape>> | undefined,
  events: Map<string, Shape>,
  options: { readonly kind: string; readonly registry: SchemaRegistry },
): void {
  if (ports === undefined) {
    return;
  }
  requireBoundedRecord(ports);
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
  requireToken(proof);
  const { proofAlternatives = [] } = spec;
  if (!Array.isArray(proofAlternatives) || proofAlternatives.length >= MAX_PROGRAM_FIELDS) {
    throw new Error("Expected bounded proof alternatives");
  }
  const proofs = new Set([proof]);
  for (const event of proofAlternatives) {
    requireToken(event);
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
      spec.requiredReceipts.length > MAX_PROGRAM_FIELDS
    ) {
      throw new Error("Expected bounded required receipts");
    }
    const seen = new Set<string>();
    for (const receipt of spec.requiredReceipts) {
      requireBoundedRecord(receipt);
      const { action, outcome } = receipt;
      requireToken(action);
      requireToken(outcome);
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

const MIN_RETRY_ATTEMPTS = 2;
const MAX_RETRY_ATTEMPTS = 16;
const MAX_RETRY_BACKOFF_MS = 3_600_000;
const MAX_RETRY_MULTIPLIER = 10;
const RETRY_FIELDS: ReadonlySet<string> = new Set([
  "maxAttempts",
  "backoffMs",
  "multiplier",
  "maxBackoffMs",
  "retryOutcomes",
  "when",
]);

function isIntegerInRange(value: number, min: number, max: number): boolean {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

function validateRetryBounds(action: string, retry: ActionRetrySpec): void {
  requireBoundedRecord(retry);
  for (const key of Object.keys(retry)) {
    if (!RETRY_FIELDS.has(key)) {
      throw new Error(`${action}: unknown retry field ${key}`);
    }
  }
  if (!isIntegerInRange(retry.maxAttempts, MIN_RETRY_ATTEMPTS, MAX_RETRY_ATTEMPTS)) {
    throw new Error(
      `${action}: retry.maxAttempts must be an integer between ${MIN_RETRY_ATTEMPTS} and ${MAX_RETRY_ATTEMPTS}`,
    );
  }
  if (!isIntegerInRange(retry.backoffMs, 0, MAX_RETRY_BACKOFF_MS)) {
    throw new Error(`${action}: retry.backoffMs must be an integer between 0 and ${MAX_RETRY_BACKOFF_MS}`);
  }
  if (retry.multiplier !== undefined && !isIntegerInRange(retry.multiplier, 1, MAX_RETRY_MULTIPLIER)) {
    throw new Error(`${action}: retry.multiplier must be an integer between 1 and ${MAX_RETRY_MULTIPLIER}`);
  }
  if (
    retry.maxBackoffMs !== undefined &&
    !isIntegerInRange(retry.maxBackoffMs, retry.backoffMs, MAX_RETRY_BACKOFF_MS)
  ) {
    throw new Error(`${action}: retry.maxBackoffMs must be an integer >= backoffMs`);
  }
  if (retry.when !== undefined) {
    validateExpr(retry.when);
  }
}

function validateEffectRetry(action: string, effect: Effect, proofs: ReadonlySet<string>): void {
  const { retry } = effect;
  if (retry === undefined) {
    return;
  }
  if (effect.caller === true) {
    throw new Error(`${action}: caller actions cannot declare automatic retry`);
  }
  validateRetryBounds(action, retry);
  const targets = retry.retryOutcomes ?? Object.keys(effect.outcomes).slice(1);
  if (!Array.isArray(targets) || targets.length === 0) {
    throw new Error(`${action}: retry requires at least one failure outcome`);
  }
  for (const target of targets) {
    if (typeof target !== "string" || !Object.hasOwn(effect.outcomes, target) || proofs.has(target)) {
      throw new Error(`${action}: invalid or proof retry outcome ${String(target)}`);
    }
  }
}

function validateEffectProviderLost(
  action: string,
  effect: Effect,
  options: { readonly proofs: ReadonlySet<string>; readonly registry: SchemaRegistry },
): void {
  const target = effect.onProviderLost;
  if (target === undefined) {
    return;
  }
  if (effect.caller === true) {
    throw new Error(`${action}: caller actions cannot declare onProviderLost`);
  }
  if (typeof target !== "string" || !Object.hasOwn(effect.outcomes, target) || options.proofs.has(target)) {
    throw new Error(`${action}: invalid or proof onProviderLost outcome ${String(target)}`);
  }
  const shape = effect.outcomes[target];
  if (shape === undefined) {
    throw new Error(`${action}: missing shape for onProviderLost outcome ${target}`);
  }
  const rawFields = { providerLost: true, reason: "provider_lost" } as const;
  const projected = Object.fromEntries(
    Object.entries(rawFields).filter(([key]) => Object.hasOwn(shape, key)),
  );
  if (!matchesShape(shape, projected, options.registry)) {
    throw new Error(
      `${action}: onProviderLost outcome ${target} must accept empty or { providerLost?, reason? } fields`,
    );
  }
}

function programStartedShape(spec: Contract, registry: SchemaRegistry): Shape {
  if (spec.input === undefined) {
    return { subject: "string" };
  }
  validateShape(spec.input, registry);
  if (Object.hasOwn(spec.input, "subject") && spec.input.subject !== "string") {
    throw new Error("program.started: subject must be string");
  }
  return { ...spec.input, subject: "string" };
}

function vocabulary(spec: Contract, extraSchemas?: SchemaRegistry): Map<string, Shape> {
  const { scope, effects, limit, emits, awakeables } = spec;
  requireToken(scope);
  const proofs = declaredProofs(spec);
  requireBoundedRecord(effects);
  if (spec.members !== undefined) {
    worklist(spec.members);
  }
  validateReceipts(spec);
  if (!isIntegerInRange(limit, 1, MAX_REQUESTS)) {
    throw new Error("Expected finite request budget");
  }
  const registry = validateSchemaRegistry({ ...spec.schemas, ...extraSchemas });
  const events = new Map<string, Shape>([["program.started", programStartedShape(spec, registry)]]);
  for (const [action, effect] of Object.entries(effects)) {
    validateShape(effect.input, registry);
    requireBoundedRecord(effect.outcomes);
    if (Object.keys(effect.outcomes).length === 0) {
      throw new Error(`${action}: no outcomes`);
    }
    validateEffectRetry(action, effect, proofs);
    validateEffectProviderLost(action, effect, { proofs, registry });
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
