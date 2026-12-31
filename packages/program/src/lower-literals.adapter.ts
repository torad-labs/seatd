import ts from "typescript";
import { type Expr, isRecordKey } from "./expr.policy.ts";
import type { Environment } from "./helper-scope.adapter.ts";

interface LiteralLoweringTools {
  readonly env: Environment;
  read(node: ts.Expression, env: Environment): Expr;
  fields(node: ts.Expression, env: Environment): Record<string, Expr>;
  initializer(prop: ts.PropertyAssignment | ts.ShorthandPropertyAssignment): ts.Expression;
  unwrap(node: ts.Expression): ts.Expression;
  fail(node: ts.Node, message?: string): never;
}

function balancedTree(parts: readonly Expr[], combine: (left: Expr, right: Expr) => Expr): Expr {
  if (parts.length === 1 && parts[0] !== undefined) {
    return parts[0];
  }
  const midpoint = Math.floor(parts.length / 2);
  return combine(
    balancedTree(parts.slice(0, midpoint), combine),
    balancedTree(parts.slice(midpoint), combine),
  );
}

function isStaticallyStringExpr(candidate: Expr): boolean {
  if (candidate.op === "lit") {
    return typeof candidate.value === "string";
  }
  return (
    candidate.op === "concat" ||
    (candidate.op === "trim" && candidate.optional !== true) ||
    (candidate.op === "json" && candidate.optional !== true) ||
    (candidate.op === "join" && candidate.optional !== true) ||
    (candidate.op === "replace" && candidate.optional !== true)
  );
}

function collectLeftChain(node: ts.BinaryExpression, operatorText: string): ts.Expression[] {
  const operands: ts.Expression[] = [];
  let cursor: ts.Expression = node;
  while (ts.isBinaryExpression(cursor) && cursor.operatorToken.getText() === operatorText) {
    operands.push(cursor.right);
    cursor = cursor.left;
  }
  operands.push(cursor);
  operands.reverse();
  return operands;
}

function lowerPlusChain(node: ts.BinaryExpression, tools: LiteralLoweringTools): Expr {
  const lowered = collectLeftChain(node, "+").map((operand) => tools.read(operand, tools.env));
  const combineAdd = (left: Expr, right: Expr): Expr => ({ op: "add", left, right, scalar: true });
  const combineConcat = (left: Expr, right: Expr): Expr => ({ op: "concat", left, right });
  const firstStringAt = lowered.findIndex(isStaticallyStringExpr);
  if (firstStringAt < 0) {
    return balancedTree(lowered, combineAdd);
  }
  if (firstStringAt <= 1) {
    return balancedTree(lowered, combineConcat);
  }
  const numericPrefix = balancedTree(lowered.slice(0, firstStringAt), combineAdd);
  return balancedTree([numericPrefix, ...lowered.slice(firstStringAt)], combineConcat);
}

function lowerCoalesceChain(node: ts.BinaryExpression, tools: LiteralLoweringTools): Expr {
  const lowered = collectLeftChain(node, "??").map((operand) => tools.read(operand, tools.env));
  return balancedTree(lowered, (left, right) => ({ op: "coalesce", left, right }));
}

function lowerTemplateLiteral(node: ts.TemplateExpression, tools: LiteralLoweringTools): Expr {
  const parts: Expr[] = [];
  if (node.head.text.length > 0) {
    parts.push({ op: "lit", value: node.head.text });
  }
  for (const span of node.templateSpans) {
    parts.push(tools.read(span.expression, tools.env));
    if (span.literal.text.length > 0) {
      parts.push({ op: "lit", value: span.literal.text });
    }
  }
  if (parts.length === 0) {
    return { op: "lit", value: "" };
  }
  if (parts.length === 1 && parts[0] !== undefined) {
    if (isStaticallyStringExpr(parts[0])) {
      return parts[0];
    }
    return { op: "concat", left: { op: "lit", value: "" }, right: parts[0] };
  }
  return balancedTree(parts, (left, right) => ({ op: "concat", left, right }));
}

function isPlainStaticObjectLiteral(node: ts.ObjectLiteralExpression): boolean {
  const seen = new Set<string>();
  for (const prop of node.properties) {
    if (
      !(
        (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) &&
        (ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name))
      )
    ) {
      return false;
    }
    if (seen.has(prop.name.text)) {
      return false;
    }
    seen.add(prop.name.text);
  }
  return true;
}

function appendDynamicObjectProp(
  prop: ts.ObjectLiteralElementLike,
  state: { readonly parts: Expr[]; pendingStatic: Record<string, Expr> },
  tools: LiteralLoweringTools,
): void {
  const flushStatic = (): void => {
    if (Object.keys(state.pendingStatic).length > 0) {
      state.parts.push({ op: "object", fields: state.pendingStatic });
      state.pendingStatic = {};
    }
  };
  if (ts.isSpreadAssignment(prop)) {
    flushStatic();
    state.parts.push(tools.read(prop.expression, tools.env));
    return;
  }
  if (ts.isPropertyAssignment(prop) && ts.isComputedPropertyName(prop.name)) {
    flushStatic();
    state.parts.push({
      op: "entry",
      key: tools.read(prop.name.expression, tools.env),
      value: tools.read(prop.initializer, tools.env),
    });
    return;
  }
  if (
    (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) &&
    (ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name))
  ) {
    if (!isRecordKey(prop.name.text)) {
      tools.fail(prop, "invalid or duplicate field");
    }
    if (Object.hasOwn(state.pendingStatic, prop.name.text)) {
      flushStatic();
    }
    state.pendingStatic[prop.name.text] = tools.read(tools.initializer(prop), tools.env);
    return;
  }
  tools.fail(prop);
}

function lowerObjectLiteral(node: ts.ObjectLiteralExpression, tools: LiteralLoweringTools): Expr {
  if (isPlainStaticObjectLiteral(node)) {
    return { op: "object", fields: tools.fields(node, tools.env) };
  }
  const state: { readonly parts: Expr[]; pendingStatic: Record<string, Expr> } = {
    parts: [],
    pendingStatic: {},
  };
  for (const prop of node.properties) {
    appendDynamicObjectProp(prop, state, tools);
  }
  if (Object.keys(state.pendingStatic).length > 0) {
    state.parts.push({ op: "object", fields: state.pendingStatic });
  }
  if (state.parts.length === 1 && state.parts[0]?.op === "entry") {
    return state.parts[0];
  }
  return { op: "merge", objects: state.parts };
}

function lowerArrayLiteral(node: ts.ArrayLiteralExpression, tools: LiteralLoweringTools): Expr {
  const hasSpread = node.elements.some((element) => ts.isSpreadElement(element));
  if (!hasSpread) {
    return { op: "array", elements: node.elements.map((element) => tools.read(element, tools.env)) };
  }
  const [first, ...tail] = node.elements;
  if (first && ts.isSpreadElement(first) && tail.length > 0 && !tail.some((el) => ts.isSpreadElement(el))) {
    let list = tools.read(first.expression, tools.env);
    for (const element of tail) {
      list = { op: "append", list, value: tools.read(element, tools.env) };
    }
    return list;
  }
  const lists: Expr[] = [];
  let pendingElements: Expr[] = [];
  const flushElements = (): void => {
    if (pendingElements.length > 0) {
      lists.push({ op: "array", elements: pendingElements });
      pendingElements = [];
    }
  };
  for (const element of node.elements) {
    if (ts.isSpreadElement(element)) {
      flushElements();
      lists.push(tools.read(element.expression, tools.env));
    } else {
      pendingElements.push(tools.read(element, tools.env));
    }
  }
  flushElements();
  return { op: "spread", lists };
}

function lowerPrefixUnary(node: ts.PrefixUnaryExpression, tools: LiteralLoweringTools): Expr {
  if (node.operator === ts.SyntaxKind.ExclamationToken) {
    return { op: "not", truthy: true, arg: tools.read(node.operand, tools.env) };
  }
  const operand = tools.unwrap(node.operand);
  if (node.operator === ts.SyntaxKind.MinusToken) {
    if (ts.isNumericLiteral(operand)) {
      const numeric = Number(operand.text);
      let negated = -numeric;
      if (numeric === 0) {
        negated = 0;
      }
      return { op: "lit", value: negated };
    }
    return { op: "sub", left: { op: "lit", value: 0 }, right: tools.read(operand, tools.env) };
  }
  if (node.operator === ts.SyntaxKind.PlusToken) {
    if (ts.isNumericLiteral(operand)) {
      return { op: "lit", value: Number(operand.text) };
    }
    return { op: "add", left: { op: "lit", value: 0 }, right: tools.read(operand, tools.env) };
  }
  return tools.fail(node);
}

export type { LiteralLoweringTools };
export {
  lowerArrayLiteral,
  lowerCoalesceChain,
  lowerObjectLiteral,
  lowerPlusChain,
  lowerPrefixUnary,
  lowerTemplateLiteral,
};
