import ts from "typescript";
import type { ConstructorScope } from "./constructor-scope.adapter.ts";
import { actionBuilder, sdkName } from "./constructor-sdk.adapter.ts";
import { fail, properties, unwrap } from "./lower-expression.adapter.ts";

function factoryName(fn: ts.SignatureDeclaration): ts.Identifier | undefined {
  if (ts.isFunctionDeclaration(fn)) {
    return fn.name;
  }
  if (ts.isArrowFunction(fn) && ts.isVariableDeclaration(fn.parent) && ts.isIdentifier(fn.parent.name)) {
    return fn.parent.name;
  }
}

// A var declaration in the same function can write the parameter without
// an assignment expression. A bare var with no initializer writes nothing.
function redeclaresParameter(use: ts.Identifier): boolean {
  const { parent } = use;
  if (ts.isBindingElement(parent)) {
    return parent.name === use;
  }
  if (!ts.isVariableDeclaration(parent) || parent.name !== use) {
    return false;
  }
  const statement = parent.parent.parent;
  return parent.initializer !== undefined || ts.isForOfStatement(statement) || ts.isForInStatement(statement);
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
  for (const use of references(parameter.name)) {
    if (redeclaresParameter(use)) {
      fail(use, "impure constructor capture: mutated value");
    }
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

// Climb patterns only when deciding whether a reference is an assignment
// target. A literal containing the same reference is not itself an alias.
function assignmentTarget(node: ts.Node): ts.Node {
  const { parent } = node;
  if (
    ts.isObjectLiteralExpression(parent) ||
    ts.isArrayLiteralExpression(parent) ||
    ts.isShorthandPropertyAssignment(parent) ||
    ts.isSpreadAssignment(parent) ||
    ts.isSpreadElement(parent) ||
    (ts.isPropertyAssignment(parent) && parent.initializer === node)
  ) {
    return assignmentTarget(parent);
  }
  return node;
}

const reflectionWrites = new Set([
  "Reflect.set",
  "Reflect.deleteProperty",
  "Reflect.defineProperty",
  "Reflect.setPrototypeOf",
]);
function reflectiveWrite(value: ts.Node, scope: ConstructorScope): boolean {
  const call = value.parent;
  if (!ts.isCallExpression(call) || call.arguments[0] !== value) {
    return false;
  }
  let target: ts.Expression = call.expression;
  const seen = new Set<ts.Node>();
  while (ts.isIdentifier(target) && !seen.has(target)) {
    seen.add(target);
    const declaration = scope.declaration(target);
    if (!(declaration && ts.isVariableDeclaration(declaration) && declaration.initializer)) {
      break;
    }
    target = unwrap(declaration.initializer);
  }
  return reflectionWrites.has(target.getText());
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
  if (builder === "program" || builder === "agent" || builder === "subprogram" || builder === "endpoint") {
    return true;
  }
  const method = call.expression;
  return (
    ts.isPropertyAccessExpression(method) &&
    method.name.text === "client" &&
    receiver(method.expression, scope, "service", seen)
  );
}

function projected(root: ts.Expression, path: readonly string[]): ts.Expression | undefined {
  const [key] = path;
  if (key === undefined) {
    return root;
  }
  if (ts.isObjectLiteralExpression(root)) {
    return properties(root).get(key);
  }
  if (ts.isArrayLiteralExpression(root)) {
    return root.elements[Number(key)];
  }
}

/** Resolve projections only from literal data, never a declared TypeScript type. */
function origin(
  input: ts.Expression,
  scope: ConstructorScope,
  kind: Receiver,
  state: { seen: ReadonlySet<ts.Node>; path: readonly string[] },
): boolean {
  const root = unwrap(input);
  const { seen, path } = state;
  if (ts.isPropertyAccessExpression(root)) {
    return origin(root.expression, scope, kind, { seen, path: [root.name.text, ...path] });
  }
  if (
    ts.isElementAccessExpression(root) &&
    (ts.isStringLiteralLike(root.argumentExpression) || ts.isNumericLiteral(root.argumentExpression))
  ) {
    return origin(root.expression, scope, kind, { seen, path: [root.argumentExpression.text, ...path] });
  }
  if (!ts.isIdentifier(root)) {
    const member = projected(root, path);
    if (!member) {
      return false;
    }
    if (member === root) {
      return ts.isCallExpression(root) && builtBy(root, scope, kind, seen);
    }
    return origin(member, scope, kind, { seen, path: path.slice(1) });
  }
  const owner = scope.declaration(root);
  if (!owner || seen.has(owner)) {
    return false;
  }
  const next = { seen: new Set(seen).add(owner), path };
  if (ts.isParameter(owner)) {
    return factoryArguments(owner, scope.references).every((value) => origin(value, scope, kind, next));
  }
  if (!ts.isVariableDeclaration(owner)) {
    return false;
  }
  return variableOrigin(owner, scope, kind, next);
}

function variableOrigin(
  owner: ts.VariableDeclaration,
  scope: ConstructorScope,
  kind: Receiver,
  next: { seen: ReadonlySet<ts.Node>; path: readonly string[] },
): boolean {
  const list = owner.parent;
  if (ts.isVariableDeclarationList(list) && ts.isForOfStatement(list.parent)) {
    const elements = unwrap(list.parent.expression);
    return (
      list.getFirstToken()?.kind === ts.SyntaxKind.ConstKeyword &&
      !list.parent.awaitModifier &&
      ts.isArrayLiteralExpression(elements) &&
      elements.elements.length > 0 &&
      elements.elements.every((element) => origin(element, scope, kind, next))
    );
  }
  return owner.initializer !== undefined && origin(owner.initializer, scope, kind, next);
}

/** Every possible factory input must have the same SDK provenance. */
function receiver(
  input: ts.Expression,
  scope: ConstructorScope,
  kind: Receiver,
  seen: ReadonlySet<ts.Node> = new Set(),
): boolean {
  return origin(input, scope, kind, { seen, path: [] });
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
    if (writes(assignmentTarget(value)) || reflectiveWrite(value, scope)) {
      fail(use, "impure constructor capture: mutated value");
    }
    const root = actionReceiver(value);
    if (root && !receiver(root, scope, "binding")) {
      fail(use, "impure constructor capture: expected an SDK action");
    }
  }
}

export { factoryArguments, immutable, receiver };
