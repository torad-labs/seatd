import ts from "typescript";
import { fail, reference } from "./lower-expression.adapter.ts";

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
function expressionCall(
  callee: string,
  ctx: { isModule: boolean; aliases: ReadonlyMap<string, string> },
): boolean {
  const dot = callee.indexOf(".");
  return (
    callee.startsWith("expr.") ||
    (ctx.isModule && dot > 0 && ctx.aliases.get(callee.slice(0, dot)) === "expr")
  );
}
// Constructor callbacks are declaration code, not an escape hatch for side effects.
function constructors(
  fn: ts.ArrowFunction,
  pattern: ts.ObjectBindingPattern,
  ctx: { isModule: boolean; aliases: ReadonlyMap<string, string> },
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
  function inspect(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const callee = reference(node.expression);
      if (!(names.has(callee) || expressionCall(callee, ctx))) {
        fail(node);
      }
    } else if (
      ts.isIdentifier(node) &&
      ["Date", "Math", "process", "Bun", "globalThis", "fetch"].includes(node.text)
    ) {
      fail(node);
    } else if (
      ts.isStatement(node) &&
      !(ts.isReturnStatement(node) || ts.isBlock(node) || ts.isIfStatement(node))
    ) {
      fail(node);
    } else if (forbidden(node)) {
      fail(node);
    }
    ts.forEachChild(node, inspect);
  }
  inspect(fn.body);
}

export { constructors };
