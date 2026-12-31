import {
  isRecordKey,
  isStateValue,
  isToken,
  MAX_ARRAY,
  MAX_DEPTH,
  MAX_EXPR_DEPTH,
  MAX_KEYS,
} from "./expr-bounds.policy.ts";
import { isRecord } from "./schema.policy.ts";

const SCALAR_BINARY_OPS: ReadonlySet<string> = new Set([
  "add",
  "sub",
  "mul",
  "eq",
  "neq",
  "gt",
  "gte",
  "lt",
  "lte",
  "concat",
]);

function validateOptionalFlag(flag: unknown): void {
  if (flag !== undefined && flag !== true) {
    throw new Error("Invalid optional chaining mode");
  }
}

function validateExprList(entries: unknown, maxLen: number, options: { label: string; next: number }): void {
  if (!Array.isArray(entries) || entries.length > maxLen) {
    throw new Error(`Invalid ${options.label} expression`);
  }
  for (const entry of entries) {
    validateExpr(entry, options.next);
  }
}

function validateCompoundObject(fields: unknown, next: number): void {
  if (!isRecord(fields) || Object.keys(fields).length > MAX_KEYS) {
    throw new Error("Invalid object expression");
  }
  for (const [key, fieldExpr] of Object.entries(fields)) {
    if (!isRecordKey(key)) {
      throw new Error(`Invalid object expression key: ${key}`);
    }
    validateExpr(fieldExpr, next);
  }
}

function validateOperands(expression: Record<string, unknown>, next: number): void {
  if (expression.operands !== undefined && expression.operands !== true) {
    throw new Error("Invalid logical operand mode");
  }
  validateExprList(expression.args, MAX_KEYS, { label: "boolean", next });
}

function validateOptionalChild(child: unknown, next: number): void {
  if (child !== undefined) {
    validateExpr(child, next);
  }
}

function validateStringOrListCall(expression: Record<string, unknown>, next: number): boolean {
  switch (expression.op) {
    case "slice":
      validateOptionalFlag(expression.optional);
      validateExpr(expression.target, next);
      validateOptionalChild(expression.start, next);
      validateOptionalChild(expression.end, next);
      return true;
    case "split":
      validateOptionalFlag(expression.optional);
      validateExpr(expression.target, next);
      validateExpr(expression.separator, next);
      validateOptionalChild(expression.limit, next);
      return true;
    case "join":
      validateOptionalFlag(expression.optional);
      validateExpr(expression.list, next);
      validateOptionalChild(expression.separator, next);
      return true;
    case "startsWith":
    case "endsWith":
      validateOptionalFlag(expression.optional);
      validateExpr(expression.target, next);
      validateExpr(expression.search, next);
      validateOptionalChild(expression.position, next);
      return true;
    case "replace":
      validateOptionalFlag(expression.optional);
      if (expression.all !== undefined && expression.all !== true) {
        throw new Error("Invalid replace mode");
      }
      validateExpr(expression.target, next);
      validateExpr(expression.search, next);
      validateExpr(expression.replacement, next);
      return true;
    default:
      return false;
  }
}

function validateSpreadOrMerge(expression: Record<string, unknown>, next: number): boolean {
  if (expression.op === "merge") {
    validateExprList(expression.objects, MAX_KEYS, { label: "object merge", next });
    return true;
  }
  if (expression.op === "entry") {
    validateExpr(expression.key, next);
    validateExpr(expression.value, next);
    return true;
  }
  if (expression.op === "spread") {
    validateExprList(expression.lists, MAX_ARRAY, { label: "array spread", next });
    return true;
  }
  return false;
}

function validateGetExpr(expression: Record<string, unknown>, next: number): void {
  validateExpr(expression.target, next);
  if (typeof expression.key !== "string") {
    validateExpr(expression.key, next);
  } else if (!isRecordKey(expression.key)) {
    throw new Error(`Invalid property key: ${expression.key}`);
  }
}

function validateCompound(expression: Record<string, unknown>, next: number): void {
  if (validateStringOrListCall(expression, next) || validateSpreadOrMerge(expression, next)) {
    return;
  }
  switch (expression.op) {
    case "get":
      validateGetExpr(expression, next);
      return;
    case "trim":
    case "integer":
    case "json":
    case "len":
      validateOptionalFlag(expression.optional);
      validateExpr(expression.target, next);
      return;
    case "and":
    case "or":
      validateOperands(expression, next);
      return;
    case "not":
      if (expression.truthy !== undefined && expression.truthy !== true) {
        throw new Error("Invalid truthiness mode");
      }
      validateExpr(expression.arg, next);
      return;
    case "if":
      validateExpr(expression.cond, next);
      validateExpr(expression.whenTrue, next);
      validateExpr(expression.whenFalse, next);
      return;
    case "object":
      validateCompoundObject(expression.fields, next);
      return;
    case "array":
      validateExprList(expression.elements, MAX_ARRAY, { label: "array", next });
      return;
    default:
      throw new Error(`Unknown expression op: ${String(expression.op)}`);
  }
}

function isValidPath(op: "state" | "event", path: unknown): boolean {
  if (!Array.isArray(path) || path.length > MAX_DEPTH) {
    return false;
  }
  if (op === "state") {
    return path.length > 0 && isToken(path[0]) && path.slice(1).every(isRecordKey);
  }
  return path.every(isRecordKey);
}

function validateLeaf(expression: Record<string, unknown>): boolean {
  const { op } = expression;
  if (op === "lit") {
    if (!isStateValue(expression.value)) {
      throw new Error("Invalid expression literal");
    }
    return true;
  }
  if (op === "state" || op === "event") {
    if (!isValidPath(op, expression.path)) {
      throw new Error("Invalid expression path");
    }
    return true;
  }
  if (op === "var") {
    if (!isToken(expression.name)) {
      throw new Error("Invalid expression variable");
    }
    return true;
  }
  return false;
}

function validateCallbackIteration(expression: Record<string, unknown>, next: number): void {
  validateOptionalFlag(expression.optional);
  if (!isToken(expression.binding)) {
    throw new Error("Invalid quantifier binding");
  }
  if (
    expression.indexBinding !== undefined &&
    (!isToken(expression.indexBinding) || expression.indexBinding === expression.binding)
  ) {
    throw new Error("Invalid quantifier index binding");
  }
  validateExpr(expression.list, next);
  if (expression.op === "map") {
    validateExpr(expression.mapper, next);
  } else {
    validateExpr(expression.predicate, next);
  }
}

function validateBinaryOrListPair(expression: Record<string, unknown>, next: number): boolean {
  const op = String(expression.op);
  if (SCALAR_BINARY_OPS.has(op)) {
    if (expression.scalar !== undefined && expression.scalar !== true) {
      throw new Error("Invalid scalar operator mode");
    }
    validateExpr(expression.left, next);
    validateExpr(expression.right, next);
    return true;
  }
  if (op === "div" || op === "mod" || op === "coalesce") {
    if (expression.scalar !== undefined) {
      throw new Error("Invalid scalar operator mode");
    }
    validateExpr(expression.left, next);
    validateExpr(expression.right, next);
    return true;
  }
  if (op === "append" || op === "includes") {
    if (op === "includes") {
      validateOptionalFlag(expression.optional);
    }
    validateExpr(expression.list, next);
    validateExpr(expression.value, next);
    return true;
  }
  return false;
}

function validateExpr(expression: unknown, depth = 0): void {
  if (depth > MAX_EXPR_DEPTH || !isRecord(expression) || typeof expression.op !== "string") {
    throw new Error("Invalid expression");
  }
  if (validateLeaf(expression)) {
    return;
  }
  const next = depth + 1;
  if (validateBinaryOrListPair(expression, next)) {
    return;
  }
  if (
    expression.op === "every" ||
    expression.op === "some" ||
    expression.op === "filter" ||
    expression.op === "map"
  ) {
    validateCallbackIteration(expression, next);
    return;
  }
  validateCompound(expression, next);
}

export { validateExpr };
