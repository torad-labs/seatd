import { type EvalScope, type Expr, MAX_ARRAY, type StateValue } from "./expr.policy.ts";

type EvalChild = (expression: Expr, scope: EvalScope, depth: number) => StateValue;

interface ChildContext {
  readonly next: number;
  readonly evalChild: EvalChild;
}

function readOptionalIndex(
  exprNode: Expr | undefined,
  scope: EvalScope,
  options: { readonly ctx: ChildContext; readonly label: string },
): number | undefined {
  if (exprNode === undefined) {
    return undefined;
  }
  const value = options.ctx.evalChild(exprNode, scope, options.ctx.next);
  if (value === null) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${options.label} requires a numeric index`);
  }
  return Math.trunc(value);
}

function evalSlice(
  expression: Extract<Expr, { op: "slice" }>,
  scope: EvalScope,
  ctx: ChildContext,
): StateValue {
  const target = ctx.evalChild(expression.target, scope, ctx.next);
  if (target === null && expression.optional === true) {
    return null;
  }
  if (typeof target !== "string" && !Array.isArray(target)) {
    throw new Error("slice requires a string or array");
  }
  if (Array.isArray(target) && target.length > MAX_ARRAY) {
    throw new Error("Array state bound exceeded");
  }
  const start = readOptionalIndex(expression.start, scope, { ctx, label: "slice" });
  const end = readOptionalIndex(expression.end, scope, { ctx, label: "slice" });
  if (typeof target === "string") {
    return target.slice(start, end);
  }
  return target.slice(start, end);
}

function evalSplit(
  expression: Extract<Expr, { op: "split" }>,
  scope: EvalScope,
  ctx: ChildContext,
): StateValue {
  const target = ctx.evalChild(expression.target, scope, ctx.next);
  if (target === null && expression.optional === true) {
    return null;
  }
  if (typeof target !== "string") {
    throw new Error("split requires a string");
  }
  const separator = ctx.evalChild(expression.separator, scope, ctx.next);
  if (typeof separator !== "string") {
    throw new Error("split separator must be a string");
  }
  const limit = readOptionalIndex(expression.limit, scope, { ctx, label: "split" });
  if (limit !== undefined && limit < 0) {
    throw new Error("split limit must be non-negative");
  }
  let parts: string[];
  if (limit === undefined) {
    parts = target.split(separator);
  } else {
    parts = target.split(separator, limit);
  }
  if (parts.length > MAX_ARRAY) {
    throw new Error("Array state bound exceeded");
  }
  return parts;
}

function formatJoinElement(entry: StateValue): string {
  if (entry === null) {
    return "";
  }
  if (typeof entry === "string") {
    return entry;
  }
  return JSON.stringify(entry);
}

function evalJoin(
  expression: Extract<Expr, { op: "join" }>,
  scope: EvalScope,
  ctx: ChildContext,
): StateValue {
  const list = ctx.evalChild(expression.list, scope, ctx.next);
  if (list === null && expression.optional === true) {
    return null;
  }
  if (!Array.isArray(list)) {
    throw new Error("join requires an array");
  }
  if (list.length > MAX_ARRAY) {
    throw new Error("Array state bound exceeded");
  }
  let separator = ",";
  if (expression.separator !== undefined) {
    const rawSep = ctx.evalChild(expression.separator, scope, ctx.next);
    if (rawSep !== null) {
      if (typeof rawSep !== "string") {
        throw new Error("join separator must be a string");
      }
      separator = rawSep;
    }
  }
  return list.map(formatJoinElement).join(separator);
}

function evalAffixCheck(
  expression: Extract<Expr, { op: "startsWith" | "endsWith" }>,
  scope: EvalScope,
  ctx: ChildContext,
): StateValue {
  const target = ctx.evalChild(expression.target, scope, ctx.next);
  if (target === null && expression.optional === true) {
    return null;
  }
  if (typeof target !== "string") {
    throw new Error(`${expression.op} requires a string`);
  }
  const search = ctx.evalChild(expression.search, scope, ctx.next);
  if (typeof search !== "string") {
    throw new Error(`${expression.op} search argument must be a string`);
  }
  const position = readOptionalIndex(expression.position, scope, { ctx, label: expression.op });
  if (expression.op === "startsWith") {
    if (position === undefined) {
      return target.startsWith(search);
    }
    return target.startsWith(search, position);
  }
  if (position === undefined) {
    return target.endsWith(search);
  }
  return target.endsWith(search, position);
}

function evalReplace(
  expression: Extract<Expr, { op: "replace" }>,
  scope: EvalScope,
  ctx: ChildContext,
): StateValue {
  const target = ctx.evalChild(expression.target, scope, ctx.next);
  if (target === null && expression.optional === true) {
    return null;
  }
  if (typeof target !== "string") {
    throw new Error("replace requires a string");
  }
  const search = ctx.evalChild(expression.search, scope, ctx.next);
  const replacement = ctx.evalChild(expression.replacement, scope, ctx.next);
  if (typeof search !== "string" || typeof replacement !== "string") {
    throw new Error("replace search and replacement must be strings");
  }
  if (expression.all === true) {
    return target.replaceAll(search, replacement);
  }
  return target.replace(search, replacement);
}

export type { ChildContext };
export { evalAffixCheck, evalJoin, evalReplace, evalSlice, evalSplit };
