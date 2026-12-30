import ts from "typescript";
import type { Expr } from "./expr.policy.ts";
import type { Environment } from "./helper-scope.adapter.ts";
import { condition } from "./lower-condition.adapter.ts";
import { collection, localCall } from "./lower-helper.adapter.ts";
import { lowerProposalCall } from "./lower-proposal.adapter.ts";

const binary = new Map<string, "add" | "sub" | "mul" | "eq" | "neq" | "gt" | "gte" | "lt" | "lte">([
  ["+", "add"],
  ["-", "sub"],
  ["*", "mul"],
  ["===", "eq"],
  ["!==", "neq"],
  [">", "gt"],
  [">=", "gte"],
  ["<", "lt"],
  ["<=", "lte"],
]);

function fail(node: ts.Node, message = "impure or unsupported expression"): never {
  const file = node.getSourceFile();
  const at = file.getLineAndCharacterOfPosition(node.getStart());
  const previewLength = 100;
  throw new Error(
    `${file.fileName}:${at.line + 1}:${at.character + 1}: ${message}: ${node.getText().slice(0, previewLength)}`,
  );
}
function unwrap(node: ts.Expression): ts.Expression {
  if (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isAsExpression(node)) {
    return unwrap(node.expression);
  }
  return node;
}
function initializer(prop: ts.PropertyAssignment | ts.ShorthandPropertyAssignment): ts.Expression {
  if (ts.isPropertyAssignment(prop)) {
    return prop.initializer;
  }
  return prop.name;
}
function properties(value: ts.Expression): Map<string, ts.Expression> {
  const node = unwrap(value);
  if (!ts.isObjectLiteralExpression(node)) {
    return fail(node, "expected static object");
  }
  const result = new Map<string, ts.Expression>();
  for (const prop of node.properties) {
    if (
      !(
        (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) &&
        (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))
      )
    ) {
      return fail(prop);
    }
    if (result.has(prop.name.text) || Object.hasOwn(Object.prototype, prop.name.text)) {
      return fail(prop, "invalid or duplicate field");
    }
    result.set(prop.name.text, initializer(prop));
  }
  return result;
}
function literal(node: ts.Expression | undefined, at: ts.Node): string {
  if (!(node && ts.isStringLiteralLike(node))) {
    return fail(at, "expected literal name");
  }
  return node.text;
}
function reference(node: ts.Expression): string {
  if (ts.isIdentifier(node)) {
    return node.text;
  }
  if (ts.isPropertyAccessExpression(node)) {
    return `${reference(node.expression)}.${node.name.text}`;
  }
  return fail(node, "expected declared handle");
}
function portName(node: ts.Expression): string {
  if (ts.isStringLiteralLike(node)) {
    return JSON.stringify(node.text);
  }
  return `${reference(node)}.name`;
}

function stateRead(node: ts.Expression, env: Environment, parts: string[]): Expr {
  if (
    env.role === "on" &&
    (parts.shift() !== "state" || !env.reads.has(parts[0] ?? "") || env.sealed.has(parts[0] ?? ""))
  ) {
    return fail(node, "undeclared or sealed state read");
  }
  if (parts.length === 0) {
    return fail(node, "whole state is private");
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
  if (root === env.state && root !== undefined) {
    return stateRead(node, env, parts);
  }
  if (root === env.event && root !== undefined) {
    return { op: "event", path: parts };
  }
  return fail(node, "unbound or impure reference");
}
const MAX_HELPER_DEPTH = 32;
function inline(node: ts.CallExpression, env: Environment): Expr {
  const name = reference(node.expression);
  if (env.locals.has(name) || name === env.state || name === env.event) {
    return fail(node, "not a callable helper");
  }
  const helper = env.library(node.getSourceFile()).get(name);
  if (helper) {
    if (env.active.length >= MAX_HELPER_DEPTH) {
      return fail(node, "helper depth exceeded");
    }
    return localCall(node, helper, env, { read: expression, fail });
  }
  const pinned = env.helpers[name];
  if (typeof pinned !== "string" || !Object.hasOwn(env.helpers, name)) {
    return fail(node, "unregistered or impure call");
  }
  return pinnedCall(node, env, pinned);
}
function pinnedCall(node: ts.CallExpression, env: Environment, pinned: string): Expr {
  const name = reference(node.expression);
  const source = ts.createSourceFile(
    `${name}.ts`,
    `(${pinned})`,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const [statement] = source.statements;
  if (!statement || source.statements.length !== 1 || !ts.isExpressionStatement(statement)) {
    return fail(node, "invalid pinned helper");
  }
  const arrow = unwrap(statement.expression);
  if (
    !ts.isArrowFunction(arrow) ||
    (arrow.modifiers?.length ?? 0) > 0 ||
    ts.isBlock(arrow.body) ||
    arrow.parameters.length !== node.arguments.length
  ) {
    return fail(node, "expected pinned expression arrow of matching arity");
  }
  const locals = new Map<string, Expr>();
  for (const [index, param] of arrow.parameters.entries()) {
    const arg = node.arguments[index];
    if (!(arg && ts.isIdentifier(param.name)) || param.initializer || param.dotDotDotToken) {
      return fail(param);
    }
    locals.set(param.name.text, expression(arg, env));
  }
  return expression(arrow.body, { ...env, event: "", state: "", locals, helpers: {} });
}
function operation(node: ts.BinaryExpression, env: Environment): Expr {
  const operator = node.operatorToken.getText();
  const left = expression(node.left, env);
  const right = expression(node.right, env);
  if (operator === "&&") {
    return { op: "and", operands: true, args: [left, right] };
  }
  if (operator === "||") {
    return { op: "or", operands: true, args: [left, right] };
  }
  const op = binary.get(operator);
  if (op) {
    if (op === "add" || op === "lt" || op === "lte" || op === "gt" || op === "gte") {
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
  return primitive(node) ?? access(node, env) ?? composite(node, env);
}
function primitive(node: ts.Expression): Expr | undefined {
  if (ts.isStringLiteralLike(node)) {
    return { op: "lit", value: node.text };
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
}
function property(node: ts.PropertyAccessExpression, env: Environment): Expr {
  if (node.questionDotToken) {
    return fail(node);
  }
  if (node.name.text === "length") {
    const target = expression(node.expression, env);
    if (target.op === "event" && target.path.length === 0) {
      // The event is a record of its payload's fields, so this names one of them.
      return { op: "event", path: ["length"] };
    }
    return { op: "len", target };
  }
  if (ts.isIdentifier(node.expression) || ts.isPropertyAccessExpression(node.expression)) {
    return lookup(node, env);
  }
  return { op: "get", target: expression(node.expression, env), key: node.name.text };
}
function access(node: ts.Expression, env: Environment): Expr | undefined {
  if (ts.isPropertyAccessExpression(node)) {
    return property(node, env);
  }
  if (ts.isElementAccessExpression(node) && !node.questionDotToken) {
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
  }
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && !node.questionDotToken) {
    return inline(node, env);
  }
  if (ts.isCallExpression(node)) {
    return collection(node, env, { read: expression, fail });
  }
}
function composite(node: ts.Expression, env: Environment): Expr {
  if (ts.isObjectLiteralExpression(node)) {
    return { op: "object", fields: fields(node, env) };
  }
  if (ts.isArrayLiteralExpression(node)) {
    const [first, ...tail] = node.elements;
    if (first && ts.isSpreadElement(first)) {
      let list = expression(first.expression, env);
      for (const element of tail) {
        list = { op: "append", list, value: expression(element, env) };
      }
      return list;
    }
    return { op: "array", elements: node.elements.map((e) => expression(e, env)) };
  }
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
    return { op: "not", truthy: true, arg: expression(node.operand, env) };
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

export { expression, fail, fields, literal, portName, properties, reference, unwrap };
