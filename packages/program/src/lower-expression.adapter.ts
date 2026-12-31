import ts from "typescript";
import { type Expr, isRecordKey } from "./expr.policy.ts";
import type { Environment } from "./helper-scope.adapter.ts";
import {
  isReferenceChain as checkReferenceChain,
  fail as failAtNode,
  initializer,
  reference as readReference,
  properties as readStaticProperties,
  literal as readStringLiteral,
  portName as resolvePortName,
  unwrap as unwrapExpression,
} from "./lower-ast.adapter.ts";
import { condition } from "./lower-condition.adapter.ts";
import {
  collection,
  MAX_HELPER_DEPTH as HELPER_DEPTH_LIMIT,
  inlineHelperCall,
} from "./lower-helper.adapter.ts";
import {
  type LiteralLoweringTools,
  lowerArrayLiteral,
  lowerCoalesceChain,
  lowerObjectLiteral,
  lowerPlusChain,
  lowerPrefixUnary,
  lowerTemplateLiteral,
} from "./lower-literals.adapter.ts";
import { lowerProposalCall } from "./lower-proposal.adapter.ts";

const fail: typeof failAtNode = failAtNode;
const unwrap: typeof unwrapExpression = unwrapExpression;
const properties: typeof readStaticProperties = readStaticProperties;
const literal: typeof readStringLiteral = readStringLiteral;
const isReferenceChain: typeof checkReferenceChain = checkReferenceChain;
const reference: typeof readReference = readReference;
const portName: typeof resolvePortName = resolvePortName;
const MAX_HELPER_DEPTH: number = HELPER_DEPTH_LIMIT;

const BINARY_OPERATORS = new Map<
  string,
  "add" | "sub" | "mul" | "div" | "mod" | "eq" | "neq" | "gt" | "gte" | "lt" | "lte"
>([
  ["+", "add"],
  ["-", "sub"],
  ["*", "mul"],
  ["/", "div"],
  ["%", "mod"],
  ["===", "eq"],
  ["!==", "neq"],
  [">", "gt"],
  [">=", "gte"],
  ["<", "lt"],
  ["<=", "lte"],
]);

function stateRead(node: ts.Expression, env: Environment, parts: string[]): Expr {
  const field = parts[1] ?? "";
  if (
    env.role === "on" &&
    (parts.shift() !== "state" ||
      field === "" ||
      env.sealed.has(field) ||
      (env.hasExplicitReads !== false && !env.reads.has(field)))
  ) {
    return fail(node, "undeclared or sealed state read");
  }
  if (parts.length === 0) {
    return fail(node, "whole state is private");
  }
  if (env.role === "on" && env.hasExplicitReads === false) {
    env.reads.add(parts[0] ?? "");
  }
  return { op: "state", path: parts };
}

function lookup(node: ts.Expression, env: Environment): Expr {
  const parts = reference(node).split(".");
  const root = parts.shift();
  let value = env.locals.get(root ?? "");
  if (value) {
    for (const key of parts) {
      value = { op: "get", target: value, key };
    }
    return value;
  }
  if (root === env.state && root !== undefined && root !== "") {
    if (
      ts.isPropertyAccessExpression(node) &&
      node.questionDotToken &&
      parts.length === 1 &&
      parts[0] === "state"
    ) {
      return fail(node, "whole state is private");
    }
    return stateRead(node, env, parts);
  }
  if (root === env.event && root !== undefined && root !== "") {
    return { op: "event", path: parts };
  }
  return fail(node, "unbound or impure reference");
}

function literalTools(env: Environment): LiteralLoweringTools {
  return { env, read: expression, fields, initializer, unwrap, fail };
}

function operation(node: ts.BinaryExpression, env: Environment): Expr {
  const operator = node.operatorToken.getText();
  const tools = literalTools(env);
  if (operator === "+") {
    return lowerPlusChain(node, tools);
  }
  if (operator === "??") {
    return lowerCoalesceChain(node, tools);
  }
  const left = expression(node.left, env);
  const right = expression(node.right, env);
  if (operator === "&&") {
    return { op: "and", operands: true, args: [left, right] };
  }
  if (operator === "||") {
    return { op: "or", operands: true, args: [left, right] };
  }
  const op = BINARY_OPERATORS.get(operator);
  if (op) {
    if (op === "lt" || op === "lte" || op === "gt" || op === "gte") {
      return { op, left, right, scalar: true };
    }
    return { op, left, right };
  }
  return fail(node);
}

function expression(raw: ts.Expression, env: Environment): Expr {
  const node = unwrap(raw);
  env.budget.remaining -= 1;
  if (env.budget.remaining < 0) {
    return fail(node, "expression expansion bound exceeded");
  }
  return primitive(node, env) ?? access(node, env) ?? composite(node, env);
}

function primitive(node: ts.Expression, env: Environment): Expr | undefined {
  if (ts.isStringLiteralLike(node)) {
    return { op: "lit", value: node.text };
  }
  if (ts.isTemplateExpression(node)) {
    return lowerTemplateLiteral(node, literalTools(env));
  }
  if (ts.isNumericLiteral(node)) {
    return { op: "lit", value: Number(node.text) };
  }
  if (node.kind === ts.SyntaxKind.NullKeyword) {
    return { op: "lit", value: null };
  }
  if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) {
    return { op: "lit", value: node.kind === ts.SyntaxKind.TrueKeyword };
  }
  return undefined;
}

function property(node: ts.PropertyAccessExpression, env: Environment): Expr {
  const isOptionalChain = ts.isPropertyAccessChain(node);
  if (node.name.text === "length") {
    const target = expression(node.expression, env);
    if (!isOptionalChain && target.op === "event" && target.path.length === 0) {
      return { op: "event", path: ["length"] };
    }
    return { op: "len", ...(isOptionalChain && { optional: true as const }), target };
  }
  if (isReferenceChain(node.expression)) {
    return lookup(node, env);
  }
  if (!isRecordKey(node.name.text)) {
    return fail(node, "invalid property key");
  }
  return { op: "get", target: expression(node.expression, env), key: node.name.text };
}

function access(node: ts.Expression, env: Environment): Expr | undefined {
  if (ts.isPropertyAccessExpression(node)) {
    return property(node, env);
  }
  if (ts.isElementAccessExpression(node)) {
    return {
      op: "get",
      target: expression(node.expression, env),
      key: expression(node.argumentExpression, env),
    };
  }
  if (ts.isIdentifier(node)) {
    return lookup(node, env);
  }
  if (ts.isCallExpression(node)) {
    const proposalExpr = lowerProposalCall(node, env, {
      expression,
      fields,
      properties,
      literal,
      reference,
      unwrap,
      fail,
    });
    if (proposalExpr !== undefined) {
      return proposalExpr;
    }
    if (ts.isIdentifier(node.expression) && !node.questionDotToken) {
      return inlineHelperCall(node, reference(node.expression), { env, reader: { read: expression, fail } });
    }
    return collection(node, env, { read: expression, fail });
  }
  return undefined;
}

function composite(node: ts.Expression, env: Environment): Expr {
  const tools = literalTools(env);
  if (ts.isObjectLiteralExpression(node)) {
    return lowerObjectLiteral(node, tools);
  }
  if (ts.isArrayLiteralExpression(node)) {
    return lowerArrayLiteral(node, tools);
  }
  if (ts.isPrefixUnaryExpression(node)) {
    return lowerPrefixUnary(node, tools);
  }
  if (ts.isConditionalExpression(node)) {
    return {
      op: "if",
      cond: condition(expression(node.condition, env)),
      whenTrue: expression(node.whenTrue, env),
      whenFalse: expression(node.whenFalse, env),
    };
  }
  if (ts.isBinaryExpression(node)) {
    return operation(node, env);
  }
  return fail(node);
}

function fields(node: ts.Expression, env: Environment): Record<string, Expr> {
  return Object.fromEntries([...properties(node)].map(([key, value]) => [key, expression(value, env)]));
}

export {
  expression,
  fail,
  fields,
  isReferenceChain,
  literal,
  MAX_HELPER_DEPTH,
  portName,
  properties,
  reference,
  unwrap,
};
