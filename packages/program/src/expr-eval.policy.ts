import { evalBinaryMath, evalNumericCmp, scalarOperation } from "./binary-operations.policy.ts";
import { type EvalScope, type Expr, isRecordKey, MAX_EXPR_DEPTH, type StateValue } from "./expr.policy.ts";
import {
  type CollectionExpr,
  deepEqual,
  evalAppend,
  evalEntry,
  evalIncludes,
  evalIteration,
  evalLen,
  evalMerge,
  evalObjectFields,
  evalSpread,
  isStateRecord,
} from "./expr-collection-eval.policy.ts";
import {
  type ChildContext,
  evalAffixCheck,
  evalJoin,
  evalReplace,
  evalSlice,
  evalSplit,
} from "./expr-string-eval.policy.ts";

function readPath(root: StateValue | undefined, path: readonly string[]): StateValue {
  let cursor: StateValue | undefined = root;
  for (const segment of path) {
    if (!(isStateRecord(cursor) && isRecordKey(segment))) {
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

function evalGet(target: StateValue, key: StateValue): StateValue {
  if (Array.isArray(target) && typeof key === "number" && Number.isSafeInteger(key)) {
    return target[key] ?? null;
  }
  if (isStateRecord(target) && typeof key === "string" && isRecordKey(key) && Object.hasOwn(target, key)) {
    return target[key] ?? null;
  }
  return null;
}

function evalStringMethod(
  expression: Extract<Expr, { op: "slice" | "split" | "join" | "startsWith" | "endsWith" | "replace" }>,
  scope: EvalScope,
  ctx: ChildContext,
): StateValue {
  switch (expression.op) {
    case "slice":
      return evalSlice(expression, scope, ctx);
    case "split":
      return evalSplit(expression, scope, ctx);
    case "join":
      return evalJoin(expression, scope, ctx);
    case "startsWith":
    case "endsWith":
      return evalAffixCheck(expression, scope, ctx);
    case "replace":
      return evalReplace(expression, scope, ctx);
    default:
      return null;
  }
}

function evalCollection(expression: CollectionExpr, scope: EvalScope, next: number): StateValue {
  const ctx: ChildContext = { next, evalChild: evalExpr };
  switch (expression.op) {
    case "every":
    case "some":
    case "filter":
    case "map":
      return evalIteration(expression, scope, ctx);
    case "len":
      return evalLen(evalExpr(expression.target, scope, next), expression.optional);
    case "append":
      return evalAppend(evalExpr(expression.list, scope, next), evalExpr(expression.value, scope, next));
    case "includes":
      return evalIncludes(expression, scope, ctx);
    case "object":
      return evalObjectFields(expression, scope, ctx);
    case "merge":
      return evalMerge(expression, scope, ctx);
    case "entry":
      return evalEntry(expression, scope, ctx);
    case "array":
      return expression.elements.map((element) => evalExpr(element, scope, next));
    case "spread":
      return evalSpread(expression, scope, ctx);
    default:
      return evalStringMethod(expression, scope, ctx);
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

function formatConcatOperand(value: StateValue): string {
  if (typeof value === "string") {
    return value;
  }
  return JSON.stringify(value);
}

function evalLogic(
  expression: Extract<Expr, { op: "and" | "or" | "not" | "if" | "concat" | "coalesce" }>,
  scope: EvalScope,
  next: number,
): StateValue {
  switch (expression.op) {
    case "and":
    case "or":
      return evalOperands(expression, scope, next);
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
    case "coalesce": {
      const left = evalExpr(expression.left, scope, next);
      if (left !== null) {
        return left;
      }
      return evalExpr(expression.right, scope, next);
    }
    case "concat":
      return (
        formatConcatOperand(evalExpr(expression.left, scope, next)) +
        formatConcatOperand(evalExpr(expression.right, scope, next))
      );
    default:
      return null;
  }
}

function isNonScalarMathOp(op: string): op is "sub" | "mul" | "div" | "mod" {
  return op === "sub" || op === "mul" || op === "div" || op === "mod";
}

function evalBinary(
  expression: Extract<
    Expr,
    { op: "add" | "sub" | "mul" | "div" | "mod" | "eq" | "neq" | "gt" | "gte" | "lt" | "lte" }
  >,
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
  if (expression.scalar && !isNonScalarMathOp(expression.op)) {
    return scalarOperation(expression.op, left, right);
  }
  if (expression.op === "add" || isNonScalarMathOp(expression.op)) {
    return evalBinaryMath(expression.op, left, right);
  }
  return evalNumericCmp(expression.op, left, right);
}

function evalUnaryTransform(
  expression: Extract<Expr, { op: "trim" | "integer" | "json" }>,
  scope: EvalScope,
  next: number,
): StateValue {
  const value = evalExpr(expression.target, scope, next);
  if (value === null && expression.optional === true) {
    return null;
  }
  if (expression.op === "trim") {
    if (typeof value !== "string") {
      throw new Error("trim requires a string");
    }
    return value.trim();
  }
  if (expression.op === "integer") {
    return Number.isSafeInteger(value);
  }
  return JSON.stringify(value);
}

const MAX_OPERATIONS = 65_536;

function evalExpr(expression: Expr, scope: EvalScope, depth = 0): StateValue {
  const budget = scope.budget ?? { remaining: MAX_OPERATIONS };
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
    case "trim":
    case "integer":
    case "json":
      return evalUnaryTransform(expression, scope, next);
    case "get": {
      const { target, key: keySpec } = expression;
      let key: StateValue;
      if (typeof keySpec === "string") {
        key = keySpec;
      } else {
        key = evalExpr(keySpec, scope, next);
      }
      return evalGet(evalExpr(target, scope, next), key);
    }
    case "add":
    case "sub":
    case "mul":
    case "div":
    case "mod":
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
    case "coalesce":
      return evalLogic(expression, scope, next);
    default:
      return evalCollection(expression, scope, next);
  }
}

export { evalExpr };
