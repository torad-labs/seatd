import { isRecord, json } from "./schema.policy.ts";

type Scalar = boolean | string | number;
type StateValue = Scalar | null | readonly StateValue[] | { readonly [key: string]: StateValue };
type Fields = Readonly<Record<string, StateValue>>;

const TOKEN: RegExp = /^[a-zA-Z][a-zA-Z0-9_.-]{0,127}$/u;
const MAX_KEYS = 64;
const MAX_DEPTH = 8;
const MAX_ARRAY = 256;
const MAX_EXPR_DEPTH = 32;

function isToken(value: unknown): value is string {
  return typeof value === "string" && TOKEN.test(value) && !Object.hasOwn(Object.prototype, value);
}

function checkStateValue(value: unknown, depth: number): boolean {
  if (depth > MAX_DEPTH) {
    return false;
  }
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return true;
  }
  if (typeof value === "number") {
    return Number.isFinite(value);
  }
  if (Array.isArray(value)) {
    return value.length <= MAX_ARRAY && value.every((entry) => checkStateValue(entry, depth + 1));
  }
  if (isRecord(value)) {
    const keys = Object.keys(value);
    return (
      keys.length <= MAX_KEYS && keys.every((key) => isToken(key) && checkStateValue(value[key], depth + 1))
    );
  }
  return false;
}

function isStateValue(value: unknown): value is StateValue {
  return json(value, new Set()) && checkStateValue(value, 0);
}

type Expr =
  | { readonly op: "lit"; readonly value: StateValue }
  | { readonly op: "state"; readonly path: readonly string[] }
  | { readonly op: "event"; readonly path: readonly string[] }
  | { readonly op: "var"; readonly name: string }
  | { readonly op: "get"; readonly target: Expr; readonly key: string | Expr }
  | { readonly op: "len"; readonly target: Expr }
  | { readonly op: "trim" | "integer" | "json"; readonly target: Expr }
  | { readonly op: "add" | "sub" | "mul"; readonly scalar?: true; readonly left: Expr; readonly right: Expr }
  | {
      readonly op: "eq" | "neq" | "gt" | "gte" | "lt" | "lte";
      readonly scalar?: true;
      readonly left: Expr;
      readonly right: Expr;
    }
  | { readonly op: "and" | "or"; readonly operands?: true; readonly args: readonly Expr[] }
  | { readonly op: "not"; readonly truthy?: true; readonly arg: Expr }
  | { readonly op: "if"; readonly cond: Expr; readonly whenTrue: Expr; readonly whenFalse: Expr }
  | { readonly op: "concat"; readonly left: Expr; readonly right: Expr }
  | { readonly op: "append"; readonly list: Expr; readonly value: Expr }
  | { readonly op: "includes"; readonly list: Expr; readonly value: Expr }
  | { readonly op: "every" | "some"; readonly list: Expr; readonly binding: string; readonly predicate: Expr }
  | { readonly op: "object"; readonly fields: Readonly<Record<string, Expr>> }
  | { readonly op: "array"; readonly elements: readonly Expr[] };

interface EvalScope {
  readonly budget?: { remaining: number };
  readonly state: Fields;
  readonly event: Fields;
  readonly bindings?: Readonly<Record<string, StateValue>>;
}

const BINARY_OPS = new Set(["add", "sub", "mul", "eq", "neq", "gt", "gte", "lt", "lte", "concat"]);

function validateCompoundObject(fields: unknown, next: number): void {
  if (!isRecord(fields) || Object.keys(fields).length > MAX_KEYS) {
    throw new Error("Invalid object expression");
  }
  for (const [key, fieldExpr] of Object.entries(fields)) {
    if (!isToken(key)) {
      throw new Error(`Invalid object expression key: ${key}`);
    }
    validateExpr(fieldExpr, next);
  }
}

function validateOperands(expression: Record<string, unknown>, next: number): void {
  if (expression.operands !== undefined && expression.operands !== true) {
    throw new Error("Invalid logical operand mode");
  }
  if (!Array.isArray(expression.args) || expression.args.length > MAX_KEYS) {
    throw new Error("Invalid boolean expression");
  }
  for (const arg of expression.args) {
    validateExpr(arg, next);
  }
}

function validateCompound(expression: Record<string, unknown>, next: number): void {
  switch (expression.op) {
    case "get":
      validateExpr(expression.target, next);
      if (typeof expression.key !== "string") {
        validateExpr(expression.key, next);
      }
      return;
    case "trim":
    case "integer":
    case "json":
    case "len":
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
      if (!Array.isArray(expression.elements) || expression.elements.length > MAX_ARRAY) {
        throw new Error("Invalid array expression");
      }
      for (const element of expression.elements) {
        validateExpr(element, next);
      }
      return;
    default:
      throw new Error(`Unknown expression op: ${String(expression.op)}`);
  }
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
    if (
      !Array.isArray(expression.path) ||
      (op === "state" && expression.path.length === 0) ||
      expression.path.length > MAX_DEPTH ||
      !expression.path.every(isToken)
    ) {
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

function validateExpr(expression: unknown, depth = 0): void {
  if (depth > MAX_EXPR_DEPTH || !isRecord(expression) || typeof expression.op !== "string") {
    throw new Error("Invalid expression");
  }
  if (validateLeaf(expression)) {
    return;
  }
  const { op } = expression;
  const next = depth + 1;
  if (BINARY_OPS.has(op)) {
    if (expression.scalar !== undefined && expression.scalar !== true) {
      throw new Error("Invalid scalar operator mode");
    }
    validateExpr(expression.left, next);
    validateExpr(expression.right, next);
    return;
  }
  if (op === "append" || op === "includes") {
    validateExpr(expression.list, next);
    validateExpr(expression.value, next);
    return;
  }
  if (op === "every" || op === "some") {
    if (!isToken(expression.binding)) {
      throw new Error("Invalid quantifier binding");
    }
    validateExpr(expression.list, next);
    validateExpr(expression.predicate, next);
    return;
  }
  validateCompound(expression, next);
}

interface IfOptions {
  readonly whenTrue: Expr;
  readonly whenFalse: Expr;
}

interface QuantifierOptions {
  readonly binding: string;
  readonly predicate: Expr;
}

const expr: {
  lit(value: StateValue): Expr;
  state(...path: string[]): Expr;
  event(...path: string[]): Expr;
  var(name: string): Expr;
  get(target: Expr, key: string | Expr): Expr;
  len(target: Expr): Expr;
  json(target: Expr): Expr;
  add(left: Expr, right: Expr): Expr;
  sub(left: Expr, right: Expr): Expr;
  mul(left: Expr, right: Expr): Expr;
  eq(left: Expr, right: Expr): Expr;
  neq(left: Expr, right: Expr): Expr;
  gt(left: Expr, right: Expr): Expr;
  gte(left: Expr, right: Expr): Expr;
  lt(left: Expr, right: Expr): Expr;
  lte(left: Expr, right: Expr): Expr;
  and(...args: Expr[]): Expr;
  or(...args: Expr[]): Expr;
  not(arg: Expr): Expr;
  if(cond: Expr, options: IfOptions): Expr;
  concat(left: Expr, right: Expr): Expr;
  append(list: Expr, value: Expr): Expr;
  includes(list: Expr, value: Expr): Expr;
  every(list: Expr, options: QuantifierOptions): Expr;
  some(list: Expr, options: QuantifierOptions): Expr;
  object(fields: Readonly<Record<string, Expr>>): Expr;
  array(elements: readonly Expr[]): Expr;
} = {
  lit: (value: StateValue): Expr => ({ op: "lit", value }),
  state: (...path: string[]): Expr => ({ op: "state", path }),
  event: (...path: string[]): Expr => ({ op: "event", path }),
  var: (name: string): Expr => ({ op: "var", name }),
  get: (target: Expr, key: string | Expr): Expr => ({ op: "get", target, key }),
  len: (target: Expr): Expr => ({ op: "len", target }),
  json: (target: Expr): Expr => ({ op: "json", target }),
  add: (left: Expr, right: Expr): Expr => ({ op: "add", left, right }),
  sub: (left: Expr, right: Expr): Expr => ({ op: "sub", left, right }),
  mul: (left: Expr, right: Expr): Expr => ({ op: "mul", left, right }),
  eq: (left: Expr, right: Expr): Expr => ({ op: "eq", left, right }),
  neq: (left: Expr, right: Expr): Expr => ({ op: "neq", left, right }),
  gt: (left: Expr, right: Expr): Expr => ({ op: "gt", left, right }),
  gte: (left: Expr, right: Expr): Expr => ({ op: "gte", left, right }),
  lt: (left: Expr, right: Expr): Expr => ({ op: "lt", left, right }),
  lte: (left: Expr, right: Expr): Expr => ({ op: "lte", left, right }),
  and: (...args: Expr[]): Expr => ({ op: "and", args }),
  or: (...args: Expr[]): Expr => ({ op: "or", args }),
  not: (arg: Expr): Expr => ({ op: "not", arg }),
  if: (cond: Expr, options: IfOptions): Expr => ({
    op: "if",
    cond,
    whenTrue: options.whenTrue,
    whenFalse: options.whenFalse,
  }),
  concat: (left: Expr, right: Expr): Expr => ({ op: "concat", left, right }),
  append: (list: Expr, value: Expr): Expr => ({ op: "append", list, value }),
  includes: (list: Expr, value: Expr): Expr => ({ op: "includes", list, value }),
  every: (list: Expr, options: QuantifierOptions): Expr => ({
    op: "every",
    list,
    binding: options.binding,
    predicate: options.predicate,
  }),
  some: (list: Expr, options: QuantifierOptions): Expr => ({
    op: "some",
    list,
    binding: options.binding,
    predicate: options.predicate,
  }),
  object: (fields: Readonly<Record<string, Expr>>): Expr => ({ op: "object", fields }),
  array: (elements: readonly Expr[]): Expr => ({ op: "array", elements }),
};

export type { EvalScope, Expr, Fields, IfOptions, QuantifierOptions, Scalar, StateValue };
export { expr, isStateValue, isToken, MAX_ARRAY, MAX_DEPTH, MAX_EXPR_DEPTH, MAX_KEYS, TOKEN, validateExpr };
