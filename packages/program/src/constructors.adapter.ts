import ts from "typescript";
import { captures, sdkCall } from "./constructor-bindings.adapter.ts";
import type { ConstructorScope } from "./constructor-scope.adapter.ts";
import { fail } from "./lower-expression.adapter.ts";

function forbidden(node: ts.Node): boolean {
  return (
    ts.isAwaitExpression(node) ||
    ts.isDeleteExpression(node) ||
    ts.isTaggedTemplateExpression(node) ||
    ts.isComputedPropertyName(node) ||
    ts.isNewExpression(node) ||
    (ts.isBinaryExpression(node) &&
      node.operatorToken.kind !== ts.SyntaxKind.ExclamationEqualsEqualsToken &&
      node.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken) ||
    ts.isPostfixUnaryExpression(node) ||
    ts.isPrefixUnaryExpression(node) ||
    ts.isFunctionLike(node)
  );
}
// Constructor callbacks are declaration code, not an escape hatch for side effects.
function constructors(fn: ts.ArrowFunction, pattern: ts.ObjectBindingPattern, scope: ConstructorScope): void {
  const names = new Set<string>();
  for (const entry of pattern.elements) {
    if (!(ts.isIdentifier(entry.name) && !entry.initializer && !entry.dotDotDotToken)) {
      fail(entry);
    }
    if (entry.propertyName && ts.isComputedPropertyName(entry.propertyName)) {
      fail(entry);
    }
    names.add(entry.name.text);
  }
  if ((fn.modifiers?.length ?? 0) > 0 || fn.parameters.length !== 1 || fn.parameters[0]?.initializer) {
    fail(fn);
  }
  inspectBody(fn.body, names, scope);
}

function inspectBody(body: ts.ConciseBody, names: ReadonlySet<string>, scope: ConstructorScope): void {
  const active = new Set<ts.Expression>();
  const checked = new Set<ts.Expression>();
  function inspectCapture(node: ts.Identifier): void {
    for (const value of captures(node, scope)) {
      inspectValue(value, node);
    }
  }
  function inspectValue(value: ts.Expression, node: ts.Identifier): void {
    if (checked.has(value)) {
      return;
    }
    if (active.has(value)) {
      fail(node, "cyclic constructor capture");
    }
    active.add(value);
    inspect(value);
    active.delete(value);
    checked.add(value);
    scope.captures.add(value);
  }
  function inspectCall(node: ts.CallExpression): void {
    const callee = node.expression;
    const isConstructor = active.size === 0 && ts.isIdentifier(callee) && names.has(callee.text);
    if (!(isConstructor || sdkCall(callee, scope, active.size > 0))) {
      fail(node);
    }
    if (
      ts.isPropertyAccessExpression(callee) &&
      (callee.name.text === "client" || callee.name.text === "from")
    ) {
      inspect(callee.expression);
    }
    for (const arg of node.arguments) {
      inspect(arg);
    }
  }
  function inspect(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      inspectCall(node);
      return;
    }
    if (ts.isIdentifier(node)) {
      inspectCapture(node);
      return;
    }
    if (ts.isTypeNode(node)) {
      return;
    }
    if (ts.isStatement(node) && !(ts.isReturnStatement(node) || ts.isBlock(node) || ts.isIfStatement(node))) {
      fail(node);
    } else if (forbidden(node)) {
      fail(node);
    }
    ts.forEachChild(node, inspect);
  }
  inspect(body);
}

function isImportBinding(decl: ts.Declaration): boolean {
  return ts.isImportSpecifier(decl) || ts.isNamespaceImport(decl) || ts.isImportClause(decl);
}

function isExternalModuleImport(decl: ts.Declaration | undefined): boolean {
  if (decl === undefined || !isImportBinding(decl)) {
    return false;
  }
  const statement = ts.findAncestor(decl, ts.isImportDeclaration);
  if (!(statement && ts.isStringLiteral(statement.moduleSpecifier))) {
    return false;
  }
  return !statement.moduleSpecifier.text.startsWith(".");
}

function unwrapStatic(node: ts.Expression): ts.Expression {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function staticCaptureIdentifier(node: ts.Expression): ts.Identifier {
  let current = unwrapStatic(node);
  while (ts.isPropertyAccessExpression(current)) {
    current = unwrapStatic(current.expression);
  }
  if (!ts.isIdentifier(current)) {
    fail(node);
  }
  return current;
}

/**
 * Validates that a build-time `instantiate(template, ...)` template argument refers only to an
 * immutable local `const` / static import binding (or alias chain) and registers the resolved value
 * for origin deep-freezing without descending into build-time helper function bodies.
 */
function inspectStaticCapture(value: ts.Expression, scope: ConstructorScope): void {
  const active = new Set<ts.Expression>();
  const checked = new Set<ts.Expression>();
  function visitTarget(target: ts.Expression, rootId: ts.Identifier): void {
    if (checked.has(target)) {
      return;
    }
    if (active.has(target)) {
      fail(rootId, "cyclic constructor capture");
    }
    active.add(target);
    const unwrapped = unwrapStatic(target);
    if (ts.isIdentifier(unwrapped) || ts.isPropertyAccessExpression(unwrapped)) {
      follow(unwrapped);
    } else {
      scope.captures.add(target);
    }
    active.delete(target);
    checked.add(target);
  }
  function follow(expr: ts.Expression): void {
    const rootId = staticCaptureIdentifier(expr);
    if (isExternalModuleImport(scope.declaration(rootId))) {
      fail(rootId);
    }
    for (const target of captures(rootId, scope)) {
      visitTarget(target, rootId);
    }
  }
  follow(value);
}

export { constructors, inspectStaticCapture };
