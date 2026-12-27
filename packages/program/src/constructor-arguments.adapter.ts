import ts from "typescript";
import type { ConstructorScope } from "./constructor-scope.adapter.ts";
import { actionBuilder, sdkName } from "./constructor-sdk.adapter.ts";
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

type Receiver = "binding" | "service" | "action";

function builtBy(
  call: ts.CallExpression,
  scope: ConstructorScope,
  kind: Receiver,
  seen: ReadonlySet<ts.Node>,
): boolean {
  const builder = sdkName(call.expression, scope);
  if (kind === "action") {
    return actionBuilder(builder);
  }
  if (builder === "service") {
    return true;
  }
  if (kind === "service") {
    return false;
  }
  if (builder === "program" || builder === "endpoint") {
    return true;
  }
  const method = call.expression;
  return (
    ts.isPropertyAccessExpression(method) &&
    method.name.text === "client" &&
    receiver(method.expression, scope, "service", seen)
  );
}

/** Every possible factory input must have the same SDK provenance. */
function receiver(
  input: ts.Expression,
  scope: ConstructorScope,
  kind: Receiver,
  seen: ReadonlySet<ts.Node> = new Set(),
): boolean {
  const root = unwrap(input);
  if (ts.isCallExpression(root)) {
    return builtBy(root, scope, kind, seen);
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
    return factoryArguments(owner, scope.references).every((value) => receiver(value, scope, kind, visited));
  }
  return (
    ts.isVariableDeclaration(owner) &&
    owner.initializer !== undefined &&
    receiver(owner.initializer, scope, kind, visited)
  );
}

function actionReceiver(value: ts.Node): ts.Expression | undefined {
  if (!(ts.isCallExpression(value.parent) && value.parent.expression === value)) {
    return;
  }
  if (!(ts.isPropertyAccessExpression(value) || ts.isElementAccessExpression(value))) {
    return;
  }
  const actions = value.expression;
  if (ts.isPropertyAccessExpression(actions) && actions.name.text === "actions") {
    return actions.expression;
  }
  if (
    ts.isElementAccessExpression(actions) &&
    ts.isStringLiteralLike(actions.argumentExpression) &&
    actions.argumentExpression.text === "actions"
  ) {
    return actions.expression;
  }
}

/** Reject rebinding and direct writes statically. Indirect writes are checked
 * on the actual initialized value, not on every container that mentions it. */
function immutable(name: ts.Identifier, scope: ConstructorScope): void {
  for (const use of scope.references(name)) {
    const value = access(use);
    if (writes(value)) {
      fail(use, "impure constructor capture: mutated value");
    }
    const root = actionReceiver(value);
    if (root && !receiver(root, scope, "binding")) {
      fail(use, "impure constructor capture: expected an SDK action");
    }
  }
}

export { factoryArguments, immutable, receiver };
