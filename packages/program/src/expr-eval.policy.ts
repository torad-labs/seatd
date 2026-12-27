import type { EvalScope, Expr, StateValue } from "./expr.policy.ts";
import { isRecord } from "./schema.policy.ts";

const MAX_ARRAY = 256;
const MAX_EXPR_DEPTH = 32;

function isStateRecord(value: unknown): value is { readonly [key: string]: StateValue } {
  return isRecord(value);
}

function readPath(root: StateValue | undefined, path: readonly string[]): StateValue {
  let cursor: StateValue | undefined = root;
  for (const segment of path) {
    if (!isStateRecord(cursor)) {
      return null;
    }
    if (Object.hasOwn(cursor, segment)) {
      cursor = cursor[segment];
    } else {
      cursor = undefined;
    }
  }
  return cursor ?? null;
}

function deepEqual(left: StateValue, right: StateValue): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function evalBinaryMath(op: "add" | "sub" | "mul", left: StateValue, right: StateValue): number {
  if (typeof left !== "number" || typeof right !== "number") {
    throw new Error(`Arithmetic ${op} requires numeric operands`);
  }
  if (op === "add") {
    return left + right;
  }
  if (op === "sub") {
    return left - right;
  }
  return left * right;
}

function evalNumericCmp(op: "gt" | "gte" | "lt" | "lte", left: StateValue, right: StateValue): boolean {
  if (typeof left !== "number" || typeof right !== "number") {
    return false;
  }
  if (op === "gt") {
    return left > right;
  }
  if (op === "gte") {
    return left >= right;
  }
  if (op === "lt") {
    return left < right;
  }
  return left <= right;
}

function evalGet(target: StateValue, key: StateValue): StateValue {
  if (Array.isArray(target) && typeof key === "number" && Number.isSafeInteger(key)) {
    return target[key] ?? null;
  }
  if (isStateRecord(target) && typeof key === "string" && Object.hasOwn(target, key)) {
    return target[key] ?? null;
  }
  return null;
}

function evalQuantifier(
  expression: Extract<Expr, { op: "every" | "some" }>,
  scope: EvalScope,
  next: number,
): boolean {
  const list = evalExpr(expression.list, scope, next);
  if (Array.isArray(list) && list.length > MAX_ARRAY) {
    throw new Error("Array state bound exceeded");
  }
  if (!Array.isArray(list)) {
    return false;
  }
  const check = (entry: StateValue): boolean =>
    evalExpr(
      expression.predicate,
      { ...scope, bindings: { ...scope.bindings, [expression.binding]: entry } },
      next,
    ) === true;
  if (expression.op === "every") {
    return list.every(check);
  }
  return list.some(check);
}

function evalLen(target: StateValue): number {
  if (typeof target === "string" || Array.isArray(target)) {
    return target.length;
  }
  if (isStateRecord(target)) {
    return Object.keys(target).length;
  }
  return 0;
}

function evalAppend(list: StateValue, value: StateValue): StateValue {
  if (!Array.isArray(list)) {
    throw new Error("Spread requires an array");
  }
  if (list.length >= MAX_ARRAY) {
    throw new Error("Array state bound exceeded");
  }
  return [...list, value];
}

function evalCollection(
  expression: Extract<Expr, { op: "len" | "append" | "includes" | "every" | "some" | "object" | "array" }>,
  scope: EvalScope,
  next: number,
): StateValue {
  switch (expression.op) {
    case "every":
    case "some":
      return evalQuantifier(expression, scope, next);
    case "len":
      return evalLen(evalExpr(expression.target, scope, next));
    case "append":
      return evalAppend(evalExpr(expression.list, scope, next), evalExpr(expression.value, scope, next));
    case "includes": {
      const list = evalExpr(expression.list, scope, next);
      const value = evalExpr(expression.value, scope, next);
      if (typeof list === "string" && typeof value === "string") {
        return list.includes(value);
      }
      if (Array.isArray(list) && list.length > MAX_ARRAY) {
        throw new Error("Array state bound exceeded");
      }
      return Array.isArray(list) && list.some((entry) => deepEqual(entry, value));
    }
    case "object": {
      const out: Record<string, StateValue> = {};
      for (const [key, fieldExpr] of Object.entries(expression.fields)) {
        out[key] = evalExpr(fieldExpr, scope, next);
      }
      return out;
    }
    case "array":
      return expression.elements.map((element) => evalExpr(element, scope, next));
    default:
      return null;
  }
}

function evalOperands(
  expression: Extract<Expr, { op: "and" | "or" }>,
  scope: EvalScope,
  next: number,
): StateValue {
  const conjunction = expression.op === "and";
  let result: StateValue = conjunction;
  for (const arg of expression.args) {
    const value = evalExpr(arg, scope, next);
    result = value;
    if (expression.operands !== true) {
      result = value === true;
    }
    if (Boolean(result) !== conjunction) {
      break;
    }
  }
  return result;
}

function evalLogic(
  expression: Extract<Expr, { op: "and" | "or" | "not" | "if" | "concat" }>,
  scope: EvalScope,
  next: number,
): StateValue {
  switch (expression.op) {
    case "and":
    case "or": {
      return evalOperands(expression, scope, next);
    }
    case "not": {
      const value = evalExpr(expression.arg, scope, next);
      if (expression.truthy === true) {
        return Boolean(value) === false;
      }
      return value !== true;
    }
    case "if":
      if (evalExpr(expression.cond, scope, next) === true) {
        return evalExpr(expression.whenTrue, scope, next);
      }
      return evalExpr(expression.whenFalse, scope, next);
    case "concat": {
      const left = evalExpr(expression.left, scope, next);
      const right = evalExpr(expression.right, scope, next);
      let leftText: string;
      if (typeof left === "string") {
        leftText = left;
      } else {
        leftText = JSON.stringify(left);
      }
      let rightText: string;
      if (typeof right === "string") {
        rightText = right;
      } else {
        rightText = JSON.stringify(right);
      }
      return leftText + rightText;
    }
    default:
      return null;
  }
}

function scalarOperation(
  op: "add" | "lt" | "lte" | "gt" | "gte",
  left: StateValue,
  right: StateValue,
): StateValue {
  if ((left !== null && typeof left === "object") || (right !== null && typeof right === "object"))
    throw new Error("Expected scalar operands for " + op);
  if (op === "add") {
    if (typeof left === "string" || typeof right === "string") return String(left) + String(right);
    return Number(left) + Number(right);
  }
  if (typeof left === "string" && typeof right === "string") {
    if (op === "lt") return left < right;
    if (op === "lte") return left <= right;
    if (op === "gt") return left > right;
    return left >= right;
  }
  return evalNumericCmp(op, Number(left), Number(right));
}

function evalBinary(
  expression: Extract<Expr, { op: "add" | "sub" | "mul" | "eq" | "neq" | "gt" | "gte" | "lt" | "lte" }>,
  scope: EvalScope,
  next: number,
): StateValue {
  const left = evalExpr(expression.left, scope, next);
  const right = evalExpr(expression.right, scope, next);
  if (expression.op === "eq") {
    return deepEqual(left, right);
  }
  if (expression.op === "neq") {
    return !deepEqual(left, right);
  }
  if (expression.scalar && expression.op !== "sub" && expression.op !== "mul")
    return scalarOperation(expression.op, left, right);
  if (expression.op === "add" || expression.op === "sub" || expression.op === "mul") {
    return evalBinaryMath(expression.op, left, right);
  }
  return evalNumericCmp(expression.op, left, right);
}

const maxOperations = 65_536;
function evalExpr(expression: Expr, scope: EvalScope, depth = 0): StateValue {
  const budget = scope.budget ?? { remaining: maxOperations };
  budget.remaining -= 1;
  if (budget.remaining < 0) {
    throw new Error("Expression operation bound exceeded");
  }
  if (scope.budget) {
    return evaluate(expression, scope, depth);
  }
  return evaluate(expression, { ...scope, budget }, depth);
}
function evaluate(expression: Expr, scope: EvalScope, depth: number): StateValue {
  if (depth > MAX_EXPR_DEPTH) {
    throw new Error("Expression evaluation depth exceeded");
  }
  const next = depth + 1;
  switch (expression.op) {
    case "lit":
      return expression.value;
    case "state":
      return readPath(scope.state, expression.path);
    case "event":
      return readPath(scope.event, expression.path);
    case "var":
      return scope.bindings?.[expression.name] ?? null;
    case "trim": {
      const value = evalExpr(expression.target, scope, next);
      if (typeof value !== "string") {
        throw new Error("trim requires a string");
      }
      return value.trim();
    }
    case "integer":
      return Number.isSafeInteger(evalExpr(expression.target, scope, next));
    case "get": {
      const { target, key: keyExpr } = expression;
      let key: StateValue;
      if (typeof keyExpr === "string") {
        key = keyExpr;
      } else {
        key = evalExpr(keyExpr, scope, next);
      }
      return evalGet(evalExpr(target, scope, next), key);
    }
    case "add":
    case "sub":
    case "mul":
    case "eq":
    case "neq":
    case "gt":
    case "gte":
    case "lt":
    case "lte":
      return evalBinary(expression, scope, next);
    case "and":
    case "or":
    case "not":
    case "if":
    case "concat":
      return evalLogic(expression, scope, next);
    default:
      return evalCollection(expression, scope, next);
  }
}

export { evalExpr };
