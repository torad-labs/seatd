import { isToken, validateExpr } from "./expr.policy.ts";
import type { CleanupIntent, Contract, Exit, Fields, Shape } from "./program-data.types.ts";
import { isProofEvent, isSuccessfulStop } from "./proof-events.policy.ts";
import { isRecord } from "./schema.policy.ts";
import { matchesFieldSchema } from "./schema-match.policy.ts";

const MAX_PROGRAM_FIELDS = 64;

function requireToken(value: unknown): asserts value is string {
  if (!isToken(value)) {
    throw new Error("Invalid program identity");
  }
}

function requireBoundedRecord(value: unknown): void {
  if (!isRecord(value) || Object.keys(value).length > MAX_PROGRAM_FIELDS) {
    throw new Error("Expected bounded program fields");
  }
  for (const key of Object.keys(value)) {
    requireToken(key);
  }
}

function checkOnExit(
  cleanups: readonly CleanupIntent[] | undefined,
  state: Fields,
  options: { readonly when: string; readonly spec: Contract },
): void {
  for (const cleanup of cleanups ?? []) {
    requireToken(cleanup.action);
    const effect = options.spec.effects[cleanup.action];
    if (effect?.caller) {
      throw new Error(`${options.when}: a caller action cannot be cleanup`);
    }
    if (cleanup.reads !== undefined) {
      requireBoundedRecord(cleanup.reads);
    }
    if (cleanup.lateReads !== undefined) {
      requireBoundedRecord(cleanup.lateReads);
    }
    checkBindingMap(cleanup.reads, cleanup.payload, {
      state,
      when: options.when,
      label: "cleanup",
      shape: effect?.input,
      schemas: options.spec.schemas,
    });
    checkBindingMap(cleanup.lateReads, undefined, {
      state,
      when: options.when,
      label: "cleanup",
      shape: effect?.input,
      schemas: options.spec.schemas,
    });
  }
}

function checkBindingMap(
  reads: Readonly<Record<string, string>> | undefined,
  payload: Readonly<Record<string, unknown>> | undefined,
  options: {
    readonly state: Fields;
    readonly when: string;
    readonly label: string;
    readonly shape?: Shape | undefined;
    readonly schemas?: Contract["schemas"] | undefined;
  },
): void {
  for (const [field, key] of Object.entries(reads ?? {})) {
    requireToken(field);
    requireToken(key);
    if (!Object.hasOwn(options.state, key)) {
      throw new Error(`${options.when}: invalid ${options.label} read ${key}`);
    }
  }
  for (const [field, expression] of Object.entries(payload ?? {})) {
    requireToken(field);
    validateExpr(expression);
    const fieldSchema = options.shape?.[field];
    if (
      fieldSchema !== undefined &&
      isRecord(expression) &&
      expression.op === "lit" &&
      !matchesFieldSchema(fieldSchema, expression.value, { registry: options.schemas ?? {} })
    ) {
      throw new Error(`${options.when}: invalid ${options.label} payload ${field}`);
    }
  }
}

function requestEffect(
  exit: Extract<Exit, { kind: "request" }>,
  spec: Contract,
  when: string,
): Contract["effects"][string] {
  requireToken(exit.action);
  const effect = spec.effects[exit.action];
  if (!effect) {
    throw new Error(`${when}: undeclared effect`);
  }
  if (
    exit.caller !== effect.caller ||
    (exit.caller !== undefined && (exit.caller !== true || exit.cap !== undefined))
  ) {
    throw new Error(`${when}: request ownership differs from objective for ${exit.action}`);
  }
  return effect;
}

function checkReplyCorrelation(
  exit: Extract<Exit, { kind: "request" }>,
  effect: Contract["effects"][string],
  options: {
    readonly suppliedKeys: Set<string>;
    readonly state: Fields;
    readonly spec: Contract;
    readonly when: string;
  },
): void {
  if (!exit.reply) {
    return;
  }
  const { field, accepted, wake } = exit.reply;
  requireToken(field);
  const outcomes = Object.keys(effect.outcomes);
  if (
    options.suppliedKeys.has(field) ||
    effect.input[field] !== "string" ||
    !outcomes.includes(accepted) ||
    wake.kind !== "awakeable" ||
    wake.isTimer === true ||
    wake.onExit !== undefined ||
    wake.onExpire.kind === "awakeable" ||
    (wake.onExpire.kind === "request" && wake.onExpire.reply)
  ) {
    throw new Error(`${options.when}: invalid reply correlation`);
  }
  options.suppliedKeys.add(field);
  checkExitReads(wake, options.state, { spec: options.spec, when: options.when });
}

function checkRequestReads(
  exit: Extract<Exit, { kind: "request" }>,
  state: Fields,
  options: { readonly spec: Contract; readonly when: string },
): void {
  const { spec, when } = options;
  const effect = requestEffect(exit, spec, when);
  checkBindingMap(undefined, exit.payload, {
    state,
    when,
    label: "request",
    shape: effect.input,
    schemas: spec.schemas,
  });
  requireBoundedRecord(exit.reads);
  const suppliedKeys = new Set([...Object.keys(exit.reads), ...Object.keys(exit.payload ?? {})]);
  checkReplyCorrelation(exit, effect, { suppliedKeys, state, spec, when });
  if (
    suppliedKeys.size !== Object.keys(effect.input).length ||
    [...suppliedKeys].some((key) => !Object.hasOwn(effect.input, key))
  ) {
    throw new Error("Incomplete effect input");
  }
  for (const [field, key] of Object.entries(exit.reads)) {
    requireToken(key);
    const fieldSchema = effect.input[field];
    const isMismatch =
      !Object.hasOwn(state, key) ||
      fieldSchema === undefined ||
      (typeof fieldSchema === "string" && fieldSchema !== "null" && typeof state[key] !== fieldSchema);
    if (isMismatch) {
      throw new Error(`${when}: invalid read ${key}`);
    }
  }
  checkOnExit(exit.onExit, state, { when, spec });
}

function checkStopReads(
  exit: Extract<Exit, { kind: "stop" }>,
  options: { readonly spec: Contract; readonly when: string },
): void {
  if (exit.evidence !== undefined) {
    validateExpr(exit.evidence);
  }
  const isSuccess = isSuccessfulStop(exit);
  const isFailure = exit.disposition === "failure" || exit.disposition === "exhausted";
  if (!(isFailure || (isSuccess && isProofEvent(options.spec, options.when)))) {
    throw new Error(`${options.when}: missing independent proof`);
  }
}

function checkEmitReads(
  exit: Extract<Exit, { kind: "emit" }>,
  state: Fields,
  options: { readonly spec: Contract; readonly when: string },
): void {
  const { spec, when } = options;
  requireToken(exit.port);
  if (!(spec.emits && Object.hasOwn(spec.emits, exit.port))) {
    throw new Error(`${when}: undeclared emit port ${exit.port}`);
  }
  checkBindingMap(exit.reads, exit.payload, {
    state,
    when,
    label: "emit",
    shape: spec.emits[exit.port],
    schemas: spec.schemas,
  });
  checkOnExit(exit.onExit, state, { when, spec });
}

function checkAwakeableReads(
  exit: Extract<Exit, { kind: "awakeable" }>,
  state: Fields,
  options: { readonly spec: Contract; readonly when: string },
): void {
  const { spec, when } = options;
  if (exit.isTimer !== undefined && exit.isTimer !== true) {
    throw new Error(`${when}: invalid timer mode`);
  }
  if (exit.isTimer === true) {
    if (exit.port !== "check.timer") {
      throw new Error(`${when}: expected reserved check.timer port on delay`);
    }
  } else {
    requireToken(exit.port);
    if (!(spec.awakeables && Object.hasOwn(spec.awakeables, exit.port))) {
      throw new Error(`${when}: undeclared awakeable port ${exit.port}`);
    }
  }
  if (!Number.isSafeInteger(exit.deadlineMs) || exit.deadlineMs < 1) {
    throw new Error(`${when}: expected positive awakeable deadline`);
  }
  checkExitReads(exit.onExpire, state, options);
  checkOnExit(exit.onExit, state, { when, spec });
}

function checkExitReads(
  exit: Exit,
  state: Fields,
  options: { readonly spec: Contract; readonly when: string },
): void {
  const { spec, when } = options;
  switch (exit.kind) {
    case "stop":
      checkStopReads(exit, options);
      return;
    case "emit":
      checkEmitReads(exit, state, options);
      return;
    case "awakeable":
      checkAwakeableReads(exit, state, options);
      return;
    case "attach":
      requireToken(exit.port);
      checkBindingMap(exit.reads, exit.payload, { state, when, label: "attach" });
      checkOnExit(exit.onExit, state, { when, spec });
      return;
    case "request":
      checkRequestReads(exit, state, options);
      return;
    default:
      return;
  }
}

export { checkExitReads, MAX_PROGRAM_FIELDS, requireBoundedRecord, requireToken };
