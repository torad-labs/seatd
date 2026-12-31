import type {
  Expr as ExprNode,
  IfOptions as IfOpts,
  MapExprOptions as MapOpts,
  QuantifierOptions as QuantOpts,
  ReplaceExprOptions as ReplaceOpts,
  SliceExprOptions as SliceOpts,
  StateValue as StateVal,
} from "./expr.types.ts";
import {
  BLOCKED_RECORD_KEYS as BLOCKED_KEYS,
  isStateValue as checkIsStateValue,
  isRecordKey as checkRecordKey,
  isToken as checkToken,
  MAX_ARRAY as LIMIT_ARRAY,
  MAX_DEPTH as LIMIT_DEPTH,
  MAX_EXPR_DEPTH as LIMIT_EXPR_DEPTH,
  MAX_KEYS as LIMIT_KEYS,
  TOKEN as TOKEN_PATTERN,
} from "./expr-bounds.policy.ts";
import { validateExpr as checkValidExpr } from "./expr-validate.policy.ts";

const expr: {
  lit(value: StateVal): ExprNode;
  state(...path: string[]): ExprNode;
  event(...path: string[]): ExprNode;
  var(name: string): ExprNode;
  get(target: ExprNode, key: string | ExprNode): ExprNode;
  len(target: ExprNode): ExprNode;
  json(target: ExprNode): ExprNode;
  add(left: ExprNode, right: ExprNode): ExprNode;
  sub(left: ExprNode, right: ExprNode): ExprNode;
  mul(left: ExprNode, right: ExprNode): ExprNode;
  div(left: ExprNode, right: ExprNode): ExprNode;
  mod(left: ExprNode, right: ExprNode): ExprNode;
  coalesce(left: ExprNode, right: ExprNode): ExprNode;
  eq(left: ExprNode, right: ExprNode): ExprNode;
  neq(left: ExprNode, right: ExprNode): ExprNode;
  gt(left: ExprNode, right: ExprNode): ExprNode;
  gte(left: ExprNode, right: ExprNode): ExprNode;
  lt(left: ExprNode, right: ExprNode): ExprNode;
  lte(left: ExprNode, right: ExprNode): ExprNode;
  and(...args: ExprNode[]): ExprNode;
  or(...args: ExprNode[]): ExprNode;
  not(arg: ExprNode): ExprNode;
  if(cond: ExprNode, options: IfOpts): ExprNode;
  concat(left: ExprNode, right: ExprNode): ExprNode;
  append(list: ExprNode, value: ExprNode): ExprNode;
  includes(list: ExprNode, value: ExprNode): ExprNode;
  every(list: ExprNode, options: QuantOpts): ExprNode;
  some(list: ExprNode, options: QuantOpts): ExprNode;
  filter(list: ExprNode, options: QuantOpts): ExprNode;
  map(list: ExprNode, options: MapOpts): ExprNode;
  slice(target: ExprNode, options?: SliceOpts): ExprNode;
  split(target: ExprNode, separator: ExprNode, options?: { readonly limit?: ExprNode }): ExprNode;
  join(list: ExprNode, separator?: ExprNode): ExprNode;
  startsWith(target: ExprNode, search: ExprNode, options?: { readonly position?: ExprNode }): ExprNode;
  endsWith(target: ExprNode, search: ExprNode, options?: { readonly position?: ExprNode }): ExprNode;
  replace(target: ExprNode, options: ReplaceOpts): ExprNode;
  object(fields: Readonly<Record<string, ExprNode>>): ExprNode;
  merge(objects: readonly ExprNode[]): ExprNode;
  entry(key: ExprNode, value: ExprNode): ExprNode;
  array(elements: readonly ExprNode[]): ExprNode;
  spread(lists: readonly ExprNode[]): ExprNode;
} = {
  lit: (value: StateVal): ExprNode => ({ op: "lit", value }),
  state: (...path: string[]): ExprNode => ({ op: "state", path }),
  event: (...path: string[]): ExprNode => ({ op: "event", path }),
  var: (name: string): ExprNode => ({ op: "var", name }),
  get: (target: ExprNode, key: string | ExprNode): ExprNode => ({ op: "get", target, key }),
  len: (target: ExprNode): ExprNode => ({ op: "len", target }),
  json: (target: ExprNode): ExprNode => ({ op: "json", target }),
  add: (left: ExprNode, right: ExprNode): ExprNode => ({ op: "add", left, right }),
  sub: (left: ExprNode, right: ExprNode): ExprNode => ({ op: "sub", left, right }),
  mul: (left: ExprNode, right: ExprNode): ExprNode => ({ op: "mul", left, right }),
  div: (left: ExprNode, right: ExprNode): ExprNode => ({ op: "div", left, right }),
  mod: (left: ExprNode, right: ExprNode): ExprNode => ({ op: "mod", left, right }),
  coalesce: (left: ExprNode, right: ExprNode): ExprNode => ({ op: "coalesce", left, right }),
  eq: (left: ExprNode, right: ExprNode): ExprNode => ({ op: "eq", left, right }),
  neq: (left: ExprNode, right: ExprNode): ExprNode => ({ op: "neq", left, right }),
  gt: (left: ExprNode, right: ExprNode): ExprNode => ({ op: "gt", left, right }),
  gte: (left: ExprNode, right: ExprNode): ExprNode => ({ op: "gte", left, right }),
  lt: (left: ExprNode, right: ExprNode): ExprNode => ({ op: "lt", left, right }),
  lte: (left: ExprNode, right: ExprNode): ExprNode => ({ op: "lte", left, right }),
  and: (...args: ExprNode[]): ExprNode => ({ op: "and", args }),
  or: (...args: ExprNode[]): ExprNode => ({ op: "or", args }),
  not: (arg: ExprNode): ExprNode => ({ op: "not", arg }),
  if: (cond: ExprNode, options: IfOpts): ExprNode => ({
    op: "if",
    cond,
    whenTrue: options.whenTrue,
    whenFalse: options.whenFalse,
  }),
  concat: (left: ExprNode, right: ExprNode): ExprNode => ({ op: "concat", left, right }),
  append: (list: ExprNode, value: ExprNode): ExprNode => ({ op: "append", list, value }),
  includes: (list: ExprNode, value: ExprNode): ExprNode => ({ op: "includes", list, value }),
  every: (list: ExprNode, options: QuantOpts): ExprNode => ({
    op: "every",
    list,
    binding: options.binding,
    ...(options.indexBinding !== undefined && { indexBinding: options.indexBinding }),
    predicate: options.predicate,
  }),
  some: (list: ExprNode, options: QuantOpts): ExprNode => ({
    op: "some",
    list,
    binding: options.binding,
    ...(options.indexBinding !== undefined && { indexBinding: options.indexBinding }),
    predicate: options.predicate,
  }),
  filter: (list: ExprNode, options: QuantOpts): ExprNode => ({
    op: "filter",
    list,
    binding: options.binding,
    ...(options.indexBinding !== undefined && { indexBinding: options.indexBinding }),
    predicate: options.predicate,
  }),
  map: (list: ExprNode, options: MapOpts): ExprNode => ({
    op: "map",
    list,
    binding: options.binding,
    ...(options.indexBinding !== undefined && { indexBinding: options.indexBinding }),
    mapper: options.mapper,
  }),
  slice: (target: ExprNode, options?: SliceOpts): ExprNode => ({
    op: "slice",
    target,
    ...(options?.start !== undefined && { start: options.start }),
    ...(options?.end !== undefined && { end: options.end }),
  }),
  split: (target: ExprNode, separator: ExprNode, options?: { readonly limit?: ExprNode }): ExprNode => ({
    op: "split",
    target,
    separator,
    ...(options?.limit !== undefined && { limit: options.limit }),
  }),
  join: (list: ExprNode, separator?: ExprNode): ExprNode => ({
    op: "join",
    list,
    ...(separator !== undefined && { separator }),
  }),
  startsWith: (target: ExprNode, search: ExprNode, options?: { readonly position?: ExprNode }): ExprNode => ({
    op: "startsWith",
    target,
    search,
    ...(options?.position !== undefined && { position: options.position }),
  }),
  endsWith: (target: ExprNode, search: ExprNode, options?: { readonly position?: ExprNode }): ExprNode => ({
    op: "endsWith",
    target,
    search,
    ...(options?.position !== undefined && { position: options.position }),
  }),
  replace: (target: ExprNode, options: ReplaceOpts): ExprNode => ({
    op: "replace",
    target,
    search: options.search,
    replacement: options.replacement,
    ...(options.isAll === true && { all: true }),
  }),
  object: (fields: Readonly<Record<string, ExprNode>>): ExprNode => ({ op: "object", fields }),
  merge: (objects: readonly ExprNode[]): ExprNode => ({ op: "merge", objects }),
  entry: (key: ExprNode, value: ExprNode): ExprNode => ({ op: "entry", key, value }),
  array: (elements: readonly ExprNode[]): ExprNode => ({ op: "array", elements }),
  spread: (lists: readonly ExprNode[]): ExprNode => ({ op: "spread", lists }),
};

const BLOCKED_RECORD_KEYS: ReadonlySet<string> = BLOCKED_KEYS;
const isRecordKey: typeof checkRecordKey = checkRecordKey;
const isStateValue: typeof checkIsStateValue = checkIsStateValue;
const isToken: typeof checkToken = checkToken;
const MAX_ARRAY: number = LIMIT_ARRAY;
const MAX_DEPTH: number = LIMIT_DEPTH;
const MAX_EXPR_DEPTH: number = LIMIT_EXPR_DEPTH;
const MAX_KEYS: number = LIMIT_KEYS;
const TOKEN: RegExp = TOKEN_PATTERN;
const validateExpr: typeof checkValidExpr = checkValidExpr;

export type {
  EvalScope,
  Expr,
  Fields,
  IfOptions,
  MapExprOptions,
  QuantifierOptions,
  ReplaceExprOptions,
  Scalar,
  SliceExprOptions,
  StateValue,
} from "./expr.types.ts";
export {
  BLOCKED_RECORD_KEYS,
  expr,
  isRecordKey,
  isStateValue,
  isToken,
  MAX_ARRAY,
  MAX_DEPTH,
  MAX_EXPR_DEPTH,
  MAX_KEYS,
  TOKEN,
  validateExpr,
};
