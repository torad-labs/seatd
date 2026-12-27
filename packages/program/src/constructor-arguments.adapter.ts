import ts from "typescript";
import type { ConstructorScope } from "./constructor-scope.adapter.ts";
import { sdkName } from "./constructor-sdk.adapter.ts";
import { fail, unwrap } from "./lower-expression.adapter.ts";

function factoryName(fn: ts.SignatureDeclaration): ts.Identifier | undefined {
  if (ts.isFunctionDeclaration(fn)) {
    return fn.name;
  }
  if (ts.isArrowFunction(fn) && ts.isVariableDeclaration(fn.parent) && ts.isIdentifier(fn.parent.name)) {
    return fn.parent.name;
  }
}

function factoryArguments(
  parameter: ts.ParameterDeclaration,
  references: (name: ts.Identifier) => readonly ts.Identifier[],
): readonly ts.Expression[] {
  const fn = parameter.parent;
  const name = factoryName(fn);
  if (!name || parameter.dotDotDotToken || !ts.isIdentifier(parameter.name)) {
    return fail(parameter);
  }
  const index = fn.parameters.indexOf(parameter);
  const uses = references(name).filter(
    (use) => use !== name && !ts.isImportSpecifier(use.parent) && !ts.isExportSpecifier(use.parent),
  );
  if (uses.length === 0) {
    return fail(parameter);
  }
  const values = new Set<ts.Expression>();
  if (parameter.initializer) {
    values.add(parameter.initializer);
  }
  for (const use of uses) {
    const call = use.parent;
    if (!ts.isCallExpression(call) || call.expression !== use || call.arguments.some(ts.isSpreadElement)) {
      return fail(parameter);
    }
    const value = call.arguments[index] ?? parameter.initializer;
    if (!value) {
      return fail(parameter);
    }
    values.add(value);
  }
  return [...values];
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
    } else if (
      ts.isArrayLiteralExpression(parent) ||
      ts.isShorthandPropertyAssignment(parent) ||
      (ts.isPropertyAssignment(parent) && parent.initializer === current) ||
      ts.isObjectLiteralExpression(parent)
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
function writesTarget(expression: ts.Expression, scope: ConstructorScope): boolean {
  let target = expression;
  const visited = new Set<ts.Node>();
  while (ts.isIdentifier(target) && !visited.has(target)) {
    visited.add(target);
    const declaration = scope.declaration(target);
    if (!(declaration && ts.isVariableDeclaration(declaration) && declaration.initializer)) {
      return false;
    }
    target = unwrap(declaration.initializer);
  }
  return writesFirst.has(target.getText());
}
// Resolve every static call site before exempting an SDK action from
// the mutator check. A lookalike collection called actions is not a handle.
function sdkBinding(input: ts.Expression, scope: ConstructorScope, seen: ReadonlySet<ts.Node>): boolean {
  const root = unwrap(input);
  if (ts.isCallExpression(root)) {
    const builder = sdkName(root.expression, scope);
    return builder === "program" || builder === "endpoint" || builder === "service";
  }
  if (!ts.isIdentifier(root)) {
    return false;
  }
  const owner = scope.declaration(root);
  if (!owner || seen.has(owner)) {
    return false;
  }
  const visited = new Set(seen).add(owner);
  if (ts.isParameter(owner)) {
    return factoryArguments(owner, scope.references).every((value) => sdkBinding(value, scope, visited));
  }
  return (
    ts.isVariableDeclaration(owner) &&
    owner.initializer !== undefined &&
    sdkBinding(owner.initializer, scope, visited)
  );
}
function sdkAction(receiver: ts.Expression, scope: ConstructorScope): boolean {
  return (
    ts.isPropertyAccessExpression(receiver) &&
    receiver.name.text === "actions" &&
    sdkBinding(receiver.expression, scope, new Set())
  );
}
function mutatingCall(call: ts.CallExpression, value: ts.Node, scope: ConstructorScope): boolean {
  if (call.arguments[0] === value) {
    return writesTarget(call.expression, scope);
  }
  if (call.expression !== value) {
    return false;
  }
  if (ts.isPropertyAccessExpression(value)) {
    return mutators.has(value.name.text) && !sdkAction(value.expression, scope);
  }
  return (
    ts.isElementAccessExpression(value) &&
    ts.isStringLiteralLike(value.argumentExpression) &&
    mutators.has(value.argumentExpression.text) &&
    !sdkAction(value.expression, scope)
  );
}

function bindAliases(name: ts.BindingName, aliases: Set<ts.Identifier>): void {
  if (ts.isIdentifier(name)) {
    aliases.add(name);
    return;
  }
  for (const element of name.elements) {
    if (ts.isBindingElement(element)) {
      bindAliases(element.name, aliases);
    }
  }
}
function follow(value: ts.Node, aliases: Set<ts.Identifier>, scope: ConstructorScope): void {
  const { parent } = value;
  if (ts.isVariableDeclaration(parent) && parent.initializer === value) {
    bindAliases(parent.name, aliases);
  } else if (
    ts.isBinaryExpression(parent) &&
    parent.right === value &&
    parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
  ) {
    fail(value, "impure constructor capture: assignment escape");
  } else if (ts.isSpreadElement(parent) || ts.isSpreadAssignment(parent)) {
    follow(access(parent), aliases, scope);
  } else {
    const parameter = helperParameter(parent, value, scope);
    if (parameter) {
      bindAliases(parameter, aliases);
      // A helper may return the argument directly, nested or forwarded.
      const returned = access(parent);
      if (writes(returned)) {
        fail(value, "impure constructor capture: mutated helper result");
      }
      follow(returned, aliases, scope);
    }
  }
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
      follow(value, aliases, scope);
    }
  }
}

// Follow the bound parameter, not its spelling. The alias set also terminates
// forwarding cycles between helpers.
function helperParameter(call: ts.Node, value: ts.Node, scope: ConstructorScope): ts.BindingName | undefined {
  if (!ts.isCallExpression(call)) {
    return;
  }
  if (mutatingCall(call, value, scope)) {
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
  if (!parameter || call.arguments.slice(0, index).some(ts.isSpreadElement)) {
    return fail(value, "impure constructor capture: unresolved helper argument");
  }
  return parameter.name;
}

export { factoryArguments, immutable };
