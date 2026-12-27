import ts from "typescript";
import type { Expr } from "./expr.policy.ts";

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
type Role = "on" | "reduce" | "spec";
interface Environment {
  readonly role: Role;
  readonly event?: string;
  readonly state?: string;
  readonly reads: Set<string>;
  readonly sealed: Set<string>;
  readonly helpers: Readonly<Record<string, string>>;
  readonly locals: Map<string, Expr>;
  readonly signature: Map<string, ts.Expression>;
}

function lookup(node: ts.Expression, env: Environment): Expr {
  const parts = reference(node).split(".");
  const root = parts.shift();
  if (root === env.state && root !== undefined) {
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
  if (root === env.event && root !== undefined) {
    return { op: "event", path: parts };
  }
  let value = env.locals.get(root ?? "");
  if (!value) {
    return fail(node, "unbound or impure reference");
  }
  for (const key of parts) {
    value = { op: "get", target: value, key };
  }
  return value;
}
function inline(node: ts.CallExpression, env: Environment): Expr {
  const name = reference(node.expression);
  const pinned = env.helpers[name];
  if (typeof pinned !== "string" || !Object.hasOwn(env.helpers, name)) {
    return fail(node, "unregistered or impure call");
  }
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
    return { op: "and", args: [left, right] };
  }
  if (operator === "||") {
    return { op: "or", args: [left, right] };
  }
  const op = binary.get(operator);
  if (op) {
    return { op, left, right };
  }

  return fail(node);
}
function expression(raw: ts.Expression, env: Environment): Expr {
  const node = unwrap(raw);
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
  if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
    return lookup(node, env);
  }
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
    return inline(node, env);
  }
  if (ts.isObjectLiteralExpression(node)) {
    return { op: "object", fields: fields(node, env) };
  }
  if (ts.isArrayLiteralExpression(node)) {
    return { op: "array", elements: node.elements.map((e) => expression(e, env)) };
  }
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
    return { op: "not", arg: expression(node.operand, env) };
  }
  if (ts.isConditionalExpression(node)) {
    return {
      op: "if",
      cond: expression(node.condition, env),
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

export type { Environment, Role };
export { expression, fail, fields, literal, portName, properties, reference, unwrap };
