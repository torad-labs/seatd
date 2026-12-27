import ts from "typescript";
import type { ConstructorScope } from "./constructor-scope.adapter.ts";
import { fail, unwrap } from "./lower-expression.adapter.ts";

function factoryName(fn: ts.SignatureDeclaration): ts.Identifier | undefined {
  if (ts.isFunctionDeclaration(fn)) {
    return fn.name;
  }
  if (ts.isArrowFunction(fn) && ts.isVariableDeclaration(fn.parent) && ts.isIdentifier(fn.parent.name)) {
    return fn.parent.name;
  }
}

function literal(value: ts.Expression): boolean {
  const input = unwrap(value);
  return (
    ts.isStringLiteralLike(input) ||
    ts.isNumericLiteral(input) ||
    input.kind === ts.SyntaxKind.TrueKeyword ||
    input.kind === ts.SyntaxKind.FalseKeyword ||
    input.kind === ts.SyntaxKind.NullKeyword
  );
}

function literalArguments(
  parameter: ts.ParameterDeclaration,
  references: (name: ts.Identifier) => readonly ts.Identifier[],
): boolean {
  const fn = parameter.parent;
  const name = factoryName(fn);
  if (!name || parameter.dotDotDotToken || !ts.isIdentifier(parameter.name)) {
    return false;
  }
  const index = fn.parameters.indexOf(parameter);
  const uses = references(name).filter(
    (use) => use !== name && !ts.isImportSpecifier(use.parent) && !ts.isExportSpecifier(use.parent),
  );
  for (const use of uses) {
    const call = use.parent;
    if (!ts.isCallExpression(call) || call.expression !== use || call.arguments.some(ts.isSpreadElement)) {
      return false;
    }
    const value = call.arguments[index] ?? parameter.initializer;
    if (!(value && literal(value))) {
      return false;
    }
  }
  return uses.length > 0;
}

function access(node: ts.Node): ts.Node {
  let current = node;
  for (;;) {
    const parent: ts.Node = current.parent;
    if (
      (ts.isPropertyAccessExpression(parent) ||
        ts.isElementAccessExpression(parent) ||
        ts.isAsExpression(parent) ||
        ts.isParenthesizedExpression(parent) ||
        ts.isNonNullExpression(parent)) &&
      parent.expression === current
    ) {
      current = parent;
    } else {
      return current;
    }
  }
}

function writes(node: ts.Node): boolean {
  const { parent } = node;
  if (ts.isBinaryExpression(parent)) {
    return (
      parent.left === node &&
      parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    );
  }
  if (ts.isPrefixUnaryExpression(parent)) {
    return (
      parent.operator === ts.SyntaxKind.PlusPlusToken || parent.operator === ts.SyntaxKind.MinusMinusToken
    );
  }
  return (
    ts.isDeleteExpression(parent) ||
    ts.isPostfixUnaryExpression(parent) ||
    ((ts.isForInStatement(parent) || ts.isForOfStatement(parent)) && parent.initializer === node)
  );
}

const mutators = new Set([
  "push",
  "pop",
  "splice",
  "shift",
  "unshift",
  "reverse",
  "sort",
  "fill",
  "copyWithin",
  "set",
  "delete",
  "clear",
]);
const writesFirst = new Set([
  "Object.assign",
  "Object.defineProperty",
  "Object.defineProperties",
  "Reflect.set",
  "Reflect.deleteProperty",
]);
function mutatingCall(call: ts.CallExpression, value: ts.Node): boolean {
  if (call.arguments[0] === value) {
    return writesFirst.has(call.expression.getText());
  }
  if (call.expression !== value) {
    return false;
  }
  if (ts.isPropertyAccessExpression(value)) {
    return mutators.has(value.name.text);
  }
  return (
    ts.isElementAccessExpression(value) &&
    ts.isStringLiteralLike(value.argumentExpression) &&
    mutators.has(value.argumentExpression.text)
  );
}

/** A const binding alone says nothing about writes through an alias or a property. */
function immutable(name: ts.Identifier, scope: ConstructorScope): void {
  const aliases = new Set([name]);
  for (const alias of aliases) {
    for (const use of scope.references(alias)) {
      const value = access(use);
      if (writes(value)) {
        fail(use, "impure constructor capture: mutated value");
      }
      const { parent } = value;
      if (ts.isVariableDeclaration(parent) && parent.initializer === value && ts.isIdentifier(parent.name)) {
        aliases.add(parent.name);
      }
      const parameter = helperParameter(parent, value, scope);
      if (parameter) {
        aliases.add(parameter);
      }
    }
  }
}

// Follow the bound parameter, not its spelling. The alias set also terminates
// forwarding cycles between helpers.
function helperParameter(call: ts.Node, value: ts.Node, scope: ConstructorScope): ts.Identifier | undefined {
  if (!ts.isCallExpression(call)) {
    return;
  }
  if (mutatingCall(call, value)) {
    fail(value, "impure constructor capture: mutated value");
  }
  if (call.expression === value || !ts.isExpression(value)) {
    return;
  }
  const target = scope.helper(call);
  if (!target) {
    return;
  }
  const index = call.arguments.indexOf(value);
  const parameter = target.parameters[index] ?? target.parameters.find((entry) => entry.dotDotDotToken);
  if (
    !(parameter && ts.isIdentifier(parameter.name)) ||
    call.arguments.slice(0, index).some(ts.isSpreadElement)
  ) {
    return fail(value, "impure constructor capture: unresolved helper argument");
  }
  return parameter.name;
}

export { immutable, literalArguments };
