import ts from "typescript";
import { isRecordKey } from "./expr.policy.ts";

function fail(node: ts.Node, message = "impure or unsupported expression"): never {
  const file = node.getSourceFile();
  const at = file.getLineAndCharacterOfPosition(node.getStart());
  const previewLength = 100;
  throw new Error(
    `${file.fileName}:${at.line + 1}:${at.character + 1}: ${message}: ${node.getText().slice(0, previewLength)}`,
  );
}

function unwrap(node: ts.Expression): ts.Expression {
  if (
    ts.isParenthesizedExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node)
  ) {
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
        (ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name))
      )
    ) {
      return fail(prop);
    }
    if (result.has(prop.name.text) || !isRecordKey(prop.name.text)) {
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

function isReferenceChain(node: ts.Expression): boolean {
  if (ts.isIdentifier(node)) {
    return true;
  }
  return ts.isPropertyAccessExpression(node) && isReferenceChain(node.expression);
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

export { fail, initializer, isReferenceChain, literal, portName, properties, reference, unwrap };
