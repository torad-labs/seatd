import {
  type EvalScope,
  type Expr,
  isRecordKey,
  isStateValue,
  MAX_ARRAY,
  MAX_KEYS,
  type StateValue,
} from "./expr.policy.ts";
import type { ChildContext } from "./expr-string-eval.policy.ts";
import { isRecord } from "./schema.policy.ts";

type CollectionExpr = Extract<
  Expr,
  {
    op:
      | "len"
      | "append"
      | "includes"
      | "every"
      | "some"
      | "filter"
      | "map"
      | "slice"
      | "split"
      | "join"
      | "startsWith"
      | "endsWith"
      | "replace"
      | "object"
      | "merge"
      | "entry"
      | "array"
      | "spread";
  }
>;

function isStateRecord(value: unknown): value is { readonly [key: string]: StateValue } {
  return isRecord(value);
}

function deepEqual(left: StateValue, right: StateValue): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function bindIterationScope(
  scope: EvalScope,
  options: {
    readonly binding: string;
    readonly indexBinding?: string | undefined;
    readonly entry: StateValue;
    readonly index: number;
  },
): EvalScope {
  return {
    ...scope,
    bindings: {
      ...scope.bindings,
      [options.binding]: options.entry,
      ...(options.indexBinding !== undefined && { [options.indexBinding]: options.index }),
    },
  };
}

function evalIteration(
  expression: Extract<Expr, { op: "every" | "some" | "filter" | "map" }>,
  scope: EvalScope,
  ctx: ChildContext,
): StateValue {
  const list = ctx.evalChild(expression.list, scope, ctx.next);
  if (list === null && expression.optional === true) {
    return null;
  }
  if (!Array.isArray(list)) {
    if (expression.op === "every" || expression.op === "some") {
      return false;
    }
    throw new Error(`${expression.op} requires an array`);
  }
  if (list.length > MAX_ARRAY) {
    throw new Error("Array state bound exceeded");
  }
  if (expression.op === "map") {
    const mapped = list.map((entry, index) =>
      ctx.evalChild(
        expression.mapper,
        bindIterationScope(scope, {
          binding: expression.binding,
          indexBinding: expression.indexBinding,
          entry,
          index,
        }),
        ctx.next,
      ),
    );
    if (!isStateValue(mapped)) {
      throw new Error("Mapped array exceeds state bounds");
    }
    return mapped;
  }
  const check = (entry: StateValue, index: number): boolean =>
    ctx.evalChild(
      expression.predicate,
      bindIterationScope(scope, {
        binding: expression.binding,
        indexBinding: expression.indexBinding,
        entry,
        index,
      }),
      ctx.next,
    ) === true;
  if (expression.op === "filter") {
    return list.filter(check);
  }
  if (expression.op === "every") {
    return list.every(check);
  }
  return list.some(check);
}

function evalLen(target: StateValue, isOptional?: boolean): number | null {
  if (target === null && isOptional === true) {
    return null;
  }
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

function evalIncludes(
  expression: Extract<Expr, { op: "includes" }>,
  scope: EvalScope,
  ctx: ChildContext,
): StateValue {
  const list = ctx.evalChild(expression.list, scope, ctx.next);
  if (list === null && expression.optional === true) {
    return null;
  }
  const value = ctx.evalChild(expression.value, scope, ctx.next);
  if (typeof list === "string" && typeof value === "string") {
    return list.includes(value);
  }
  if (Array.isArray(list) && list.length > MAX_ARRAY) {
    throw new Error("Array state bound exceeded");
  }
  return Array.isArray(list) && list.some((entry) => deepEqual(entry, value));
}

function evalObjectFields(
  expression: Extract<Expr, { op: "object" }>,
  scope: EvalScope,
  ctx: ChildContext,
): StateValue {
  const out: Record<string, StateValue> = {};
  for (const [key, fieldExpr] of Object.entries(expression.fields)) {
    if (!isRecordKey(key)) {
      throw new Error(`Invalid object key: ${key}`);
    }
    out[key] = ctx.evalChild(fieldExpr, scope, ctx.next);
  }
  if (!isStateValue(out)) {
    throw new Error("Object state bound exceeded");
  }
  return out;
}

function evalMerge(
  expression: Extract<Expr, { op: "merge" }>,
  scope: EvalScope,
  ctx: ChildContext,
): StateValue {
  const merged: Record<string, StateValue> = {};
  for (const partExpr of expression.objects) {
    const part = ctx.evalChild(partExpr, scope, ctx.next);
    if (part !== null) {
      if (!isStateRecord(part)) {
        throw new Error("Object spread requires an object or null");
      }
      for (const [key, entry] of Object.entries(part)) {
        if (!isRecordKey(key)) {
          throw new Error(`Invalid object key: ${key}`);
        }
        merged[key] = entry;
      }
    }
  }
  if (Object.keys(merged).length > MAX_KEYS || !isStateValue(merged)) {
    throw new Error("Object state bound exceeded");
  }
  return merged;
}

function evalEntry(
  expression: Extract<Expr, { op: "entry" }>,
  scope: EvalScope,
  ctx: ChildContext,
): StateValue {
  const key = ctx.evalChild(expression.key, scope, ctx.next);
  if (!isRecordKey(key)) {
    throw new Error(`Invalid object key: ${JSON.stringify(key)}`);
  }
  const value = ctx.evalChild(expression.value, scope, ctx.next);
  const record: Record<string, StateValue> = { [key]: value };
  if (!isStateValue(record)) {
    throw new Error("Object state bound exceeded");
  }
  return record;
}

function evalSpread(
  expression: Extract<Expr, { op: "spread" }>,
  scope: EvalScope,
  ctx: ChildContext,
): StateValue {
  const out: StateValue[] = [];
  for (const listExpr of expression.lists) {
    const part = ctx.evalChild(listExpr, scope, ctx.next);
    if (!Array.isArray(part)) {
      throw new Error("Spread requires an array");
    }
    if (out.length + part.length > MAX_ARRAY) {
      throw new Error("Array state bound exceeded");
    }
    out.push(...part);
  }
  return out;
}

export type { CollectionExpr };
export {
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
};
