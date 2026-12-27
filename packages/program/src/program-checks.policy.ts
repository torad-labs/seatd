import { isProofEvent } from "./proof-events.policy.ts";
import { isToken, validateExpr } from "./expr.policy.ts";
import type {
  CleanupIntent,
  Contract,
  ControllerIntent,
  Effect,
  Exit,
  Fields,
  Reducer,
  Shape,
} from "./program.types.ts";
import { isRecord } from "./schema.policy.ts";

const maximum = 64;
const minMenuOptions = 2;

function name(value: unknown): asserts value is string {
  if (!isToken(value)) {
    throw new Error("Invalid program identity");
  }
}

function record(value: unknown): void {
  if (!isRecord(value) || Object.keys(value).length > maximum) {
    throw new Error("Expected bounded program fields");
  }
  for (const key of Object.keys(value)) {
    name(key);
  }
}

function validatePatch(
  reducer: Reducer | undefined,
  state: Fields,
  options: { fields: Shape; id: string },
): void {
  const patch = reducer?.patch ?? {};
  record(patch);
  for (const [key, field] of Object.entries(patch)) {
    name(field);
    const fieldSchema = options.fields[field];
    const isInvalid =
      !Object.hasOwn(state, key) ||
      fieldSchema === undefined ||
      (typeof fieldSchema === "string" && fieldSchema !== "null" && typeof state[key] !== fieldSchema);
    if (isInvalid) {
      throw new Error(`${options.id}: cannot write ${field} to ${key}`);
    }
  }
  if (reducer?.compute !== undefined) {
    record(reducer.compute);
    for (const [key, expression] of Object.entries(reducer.compute)) {
      if (!Object.hasOwn(state, key)) {
        throw new Error(`${options.id}: cannot compute undeclared state ${key}`);
      }
      validateExpr(expression);
    }
  }
}

function checkOnExit(cleanups: readonly CleanupIntent[] | undefined, state: Fields, when: string): void {
  for (const cleanup of cleanups ?? []) {
    name(cleanup.action);
    checkBindingMap(cleanup.reads, cleanup.payload, { state, when, label: "cleanup" });
  }
}

function checkBindingMap(
  reads: Readonly<Record<string, string>> | undefined,
  payload: Readonly<Record<string, unknown>> | undefined,
  options: { readonly state: Fields; readonly when: string; readonly label: string },
): void {
  for (const [field, key] of Object.entries(reads ?? {})) {
    name(field);
    name(key);
    if (!Object.hasOwn(options.state, key)) {
      throw new Error(`${options.when}: invalid ${options.label} read ${key}`);
    }
  }
  for (const [field, expression] of Object.entries(payload ?? {})) {
    name(field);
    validateExpr(expression);
  }
}

function checkRequestReads(
  exit: Extract<Exit, { kind: "request" }>,
  state: Fields,
  options: { spec: Contract; when: string },
): void {
  const { spec, when } = options;
  name(exit.action);
  const effect = spec.effects[exit.action];
  if (!effect) {
    throw new Error(`${when}: undeclared effect`);
  }
  checkBindingMap(undefined, exit.payload, { state, when, label: "request" });
  record(exit.reads);
  const suppliedKeys = new Set([...Object.keys(exit.reads), ...Object.keys(exit.payload ?? {})]);
  if (exit.reply) {
    const { field, accepted, wake } = exit.reply;
    name(field);
    const outcomes = Object.keys(effect.outcomes);
    if (
      suppliedKeys.has(field) ||
      effect.input[field] !== "string" ||
      !outcomes.includes(accepted) ||
      wake.kind !== "awakeable" ||
      wake.onExit !== undefined ||
      wake.onExpire.kind === "awakeable" ||
      (wake.onExpire.kind === "request" && wake.onExpire.reply)
    )
      throw new Error(when + ": invalid reply correlation");
    suppliedKeys.add(field);
    checkReads(wake, state, options);
  }
  if (
    suppliedKeys.size !== Object.keys(effect.input).length ||
    [...suppliedKeys].some((key) => !Object.hasOwn(effect.input, key))
  ) {
    throw new Error("Incomplete effect input");
  }
  for (const [field, key] of Object.entries(exit.reads)) {
    name(key);
    const fieldSchema = effect.input[field];
    const isMismatch =
      !Object.hasOwn(state, key) ||
      fieldSchema === undefined ||
      (typeof fieldSchema === "string" && fieldSchema !== "null" && typeof state[key] !== fieldSchema);
    if (isMismatch) {
      throw new Error(`${when}: invalid read ${key}`);
    }
  }
  checkOnExit(exit.onExit, state, when);
}

function checkStopReads(
  exit: Extract<Exit, { kind: "stop" }>,
  options: { spec: Contract; when: string },
): void {
  if (exit.evidence !== undefined) {
    validateExpr(exit.evidence);
  }
  const isSuccess = exit.disposition === "success" || exit.disposition === "graduated";
  const isFailure = exit.disposition === "failure" || exit.disposition === "exhausted";
  if (!(isFailure || (isSuccess && isProofEvent(options.spec, options.when)))) {
    throw new Error(`${options.when}: missing independent proof`);
  }
}

function checkReads(exit: Exit, state: Fields, options: { spec: Contract; when: string }): void {
  const { spec, when } = options;
  if (exit.kind === "stop") {
    checkStopReads(exit, options);
    return;
  }
  if (exit.kind === "emit") {
    name(exit.port);
    if (!(spec.emits && Object.hasOwn(spec.emits, exit.port))) {
      throw new Error(`${when}: undeclared emit port ${exit.port}`);
    }
    checkBindingMap(exit.reads, exit.payload, { state, when, label: "emit" });
    checkOnExit(exit.onExit, state, when);
    return;
  }
  if (exit.kind === "awakeable") {
    name(exit.port);
    if (!(spec.awakeables && Object.hasOwn(spec.awakeables, exit.port))) {
      throw new Error(`${when}: undeclared awakeable port ${exit.port}`);
    }
    if (!Number.isSafeInteger(exit.deadlineMs) || exit.deadlineMs < 1) {
      throw new Error(`${when}: expected positive awakeable deadline`);
    }
    checkReads(exit.onExpire, state, options);
    checkOnExit(exit.onExit, state, when);
    return;
  }
  if (exit.kind === "attach") {
    name(exit.port);
    checkBindingMap(exit.reads, exit.payload, { state, when, label: "attach" });
    checkOnExit(exit.onExit, state, when);
    return;
  }
  checkRequestReads(exit, state, options);
}

function possibleFromMenu(
  intent: Extract<ControllerIntent, { kind: "choose"; port: string }>,
  ruleId: string,
): readonly Exit[] {
  name(intent.port);
  if (
    intent.fromView !== undefined &&
    (intent.fromView !== true || intent.defaultOption !== undefined || intent.context.length > 0)
  ) {
    throw new Error(`${ruleId}: view menus use only the current observation and offered moves`);
  }
  const optionEntries = Object.entries(intent.options);
  if (optionEntries.length < minMenuOptions || optionEntries.length > maximum) {
    throw new Error(`${ruleId}: choice menu requires 2 to ${maximum} options`);
  }
  for (const [optionName] of optionEntries) {
    name(optionName);
  }
  if (intent.defaultOption !== undefined && !Object.hasOwn(intent.options, intent.defaultOption)) {
    throw new Error(`${ruleId}: unknown defaultOption ${intent.defaultOption}`);
  }
  return Object.values(intent.options);
}

function possibleFromIntent(
  intent: ControllerIntent,
  reducer: Reducer | undefined,
  ruleId: string,
): readonly Exit[] {
  if (intent.kind === "match") {
    if (intent.branches.length === 0) {
      throw new Error(`${ruleId}: match requires at least one branch`);
    }
    return intent.branches.flatMap((branch) => {
      if (branch.guard !== undefined) {
        validateExpr(branch.guard);
      }
      return possibleFromIntent(branch.intent, reducer, ruleId);
    });
  }
  if (intent.kind !== "choose") {
    return [intent];
  }
  if ("options" in intent) {
    return possibleFromMenu(intent, ruleId);
  }
  name(intent.field);
  const patch = reducer?.patch ?? {};
  const compute = reducer?.compute ?? {};
  if (!(Object.hasOwn(patch, intent.field) || Object.hasOwn(compute, intent.field))) {
    throw new Error(`${ruleId}: choice requires a fresh reduction`);
  }
  return [intent.yes, intent.no];
}

function checkChoiceContext(intent: ControllerIntent, state: Fields, ruleId: string): void {
  if (intent.kind === "match") {
    for (const branch of intent.branches) {
      checkChoiceContext(branch.intent, state, ruleId);
    }
    return;
  }
  if (intent.kind !== "choose") {
    return;
  }
  if ("options" in intent) {
    for (const key of intent.context) {
      name(key);
      if (!Object.hasOwn(state, key)) {
        throw new Error(`${ruleId}: undeclared choice context key ${key}`);
      }
    }
    return;
  }
  if (typeof state[intent.field] !== "boolean") {
    throw new Error(`${ruleId}: expected Boolean choice`);
  }
}

function destinations(exits: readonly Exit[], spec: Contract): string[] {
  return exits.flatMap((exit) => {
    if (exit.kind === "stop") {
      return [];
    }
    if (exit.kind === "emit") {
      return [exit.port];
    }
    if (exit.kind === "awakeable") {
      return [exit.port, ...destinations([exit.onExpire], spec)];
    }
    if (exit.kind === "attach") {
      const effect: Effect | undefined = spec.effects[exit.port];
      if (effect) {
        return Object.keys(effect.outcomes);
      }
      return [exit.port];
    }
    const effect: Effect | undefined = spec.effects[exit.action];
    if (!effect) {
      throw new Error(`Unknown action ${exit.action}`);
    }
    const outcomes = Object.keys(effect.outcomes);
    if (!exit.reply) return outcomes;
    const { accepted, wake } = exit.reply;
    return [...outcomes.filter((event) => event !== accepted), ...destinations([wake], spec)];
  });
}

export {
  checkChoiceContext,
  checkReads,
  destinations,
  maximum,
  name,
  possibleFromIntent,
  record,
  validatePatch,
};
