import ts from "typescript";
import type { PermittedArgument } from "./constructor-arguments.adapter.ts";
import { capture, expressionCall } from "./constructor-bindings.adapter.ts";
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
function constructors(
  fn: ts.ArrowFunction,
  pattern: ts.ObjectBindingPattern,
  permitted?: PermittedArgument,
): void {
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
  inspectBody(fn.body, names, permitted);
}

function inspectBody(body: ts.ConciseBody, names: ReadonlySet<string>, permitted?: PermittedArgument): void {
  const active = new Set<ts.Expression>();
  const checked = new Set<ts.Expression>();
  function inspectCapture(node: ts.Identifier): void {
    const value = capture(node, permitted);
    if (!value || checked.has(value)) {
      return;
    }
    if (active.has(value)) {
      fail(node, "cyclic constructor capture");
    }
    active.add(value);
    inspect(value);
    active.delete(value);
    checked.add(value);
  }
  function inspectCall(node: ts.CallExpression): void {
    const callee = node.expression;
    const isConstructor = active.size === 0 && ts.isIdentifier(callee) && names.has(callee.text);
    if (!(isConstructor || expressionCall(callee))) {
      fail(node);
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

export { constructors };
