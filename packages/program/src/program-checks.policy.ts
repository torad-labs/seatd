import { validateExpr } from "./expr.policy.ts";
import type { ControllerIntent, Exit, Fields, Reducer, Shape } from "./program-data.types.ts";
import { MAX_PROGRAM_FIELDS, requireBoundedRecord, requireToken } from "./program-input-checks.policy.ts";

const minMenuOptions = 2;

function validatePatch(
  reducer: Reducer | undefined,
  state: Fields,
  options: { fields: Shape; id: string },
): void {
  const patch = reducer?.patch ?? {};
  requireBoundedRecord(patch);
  for (const [key, field] of Object.entries(patch)) {
    requireToken(field);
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
    requireBoundedRecord(reducer.compute);
    for (const [key, expression] of Object.entries(reducer.compute)) {
      if (!Object.hasOwn(state, key)) {
        throw new Error(`${options.id}: cannot compute undeclared state ${key}`);
      }
      validateExpr(expression);
    }
  }
}

function possibleFromMenu(
  intent: Extract<ControllerIntent, { kind: "choose"; port: string }>,
  ruleId: string,
): readonly Exit[] {
  requireToken(intent.port);
  if (
    intent.fromView !== undefined &&
    (intent.fromView !== true || intent.defaultOption !== undefined || intent.context.length > 0)
  ) {
    throw new Error(`${ruleId}: view menus use only the current observation and offered moves`);
  }
  const optionEntries = Object.entries(intent.options);
  if (optionEntries.length < minMenuOptions || optionEntries.length > MAX_PROGRAM_FIELDS) {
    throw new Error(`${ruleId}: choice menu requires 2 to ${MAX_PROGRAM_FIELDS} options`);
  }
  for (const [optionName] of optionEntries) {
    requireToken(optionName);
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
  requireToken(intent.field);
  const patch = reducer?.patch ?? {};
  const compute = reducer?.compute ?? {};
  if (!(Object.hasOwn(patch, intent.field) || Object.hasOwn(compute, intent.field))) {
    throw new Error(`${ruleId}: choice requires a fresh reduction`);
  }
  return [intent.yes, intent.no];
}

/** An exit and every exit its waits expire to, in the order they are reached. */
function withExpiryRoutes(exit: Exit): readonly Exit[] {
  if (exit.kind === "awakeable") {
    return [exit, ...withExpiryRoutes(exit.onExpire)];
  }
  if (exit.kind === "request" && exit.reply) {
    return [exit, ...withExpiryRoutes(exit.reply.wake)];
  }
  return [exit];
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
      requireToken(key);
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

export { checkChoiceContext, possibleFromIntent, validatePatch, withExpiryRoutes };
