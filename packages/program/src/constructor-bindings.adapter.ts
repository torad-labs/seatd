import ts from "typescript";
import { factoryArguments, immutable, receiver } from "./constructor-arguments.adapter.ts";
import type { ConstructorScope } from "./constructor-scope.adapter.ts";
import { sdkName } from "./constructor-sdk.adapter.ts";
import { fail } from "./lower-expression.adapter.ts";

function sdkCall(node: ts.Expression, scope: ConstructorScope, isCaptured: boolean): boolean {
  const sdk = sdkName(node, scope);
  if (sdk === "expr") {
    return true;
  }
  if (sdk !== undefined) {
    return isCaptured;
  }
  if (!(ts.isPropertyAccessExpression(node) && (node.name.text === "client" || node.name.text === "from"))) {
    return false;
  }
  if (node.name.text === "from") {
    return receiver(node.expression, scope, "action");
  }
  return receiver(node.expression, scope, "service");
}

function initializer(declaration: ts.VariableDeclaration, node: ts.Identifier): ts.Expression {
  const list = declaration.parent;
  if (
    !(ts.isVariableDeclarationList(list) && ts.isIdentifier(declaration.name)) ||
    list.getFirstToken()?.kind !== ts.SyntaxKind.ConstKeyword
  ) {
    return fail(node);
  }
  if (ts.isForOfStatement(list.parent)) {
    if (list.parent.awaitModifier) {
      return fail(node);
    }
    return list.parent.expression;
  }
  return declaration.initializer ?? fail(node);
}

function namespaceValue(node: ts.Identifier, scope: ConstructorScope): ts.Expression | undefined {
  const { parent } = node;
  if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
    const imported = scope.declaration(node);
    if (imported && ts.isNamespaceImport(imported) && ts.isIdentifier(parent.name)) {
      const target = scope.declaration(parent.name);
      if (!(target && ts.isVariableDeclaration(target))) {
        return fail(node);
      }
      immutable(parent.name, scope);
      return initializer(target, node);
    }
  }
}

function captures(node: ts.Identifier, scope: ConstructorScope): readonly ts.Expression[] {
  const { parent } = node;
  if ((ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent)) && parent.name === node) {
    return [];
  }
  const member = namespaceValue(node, scope);
  if (member) {
    return [member];
  }
  const declaration = scope.declaration(node);
  if (!declaration && node.text === "undefined") {
    return [];
  }
  if (!declaration) {
    return fail(node);
  }
  immutable(node, scope);
  if (ts.isParameter(declaration)) {
    return factoryArguments(declaration, scope.references);
  }
  if (ts.isVariableDeclaration(declaration)) {
    return [initializer(declaration, node)];
  }
  if (ts.isExportAssignment(declaration)) {
    return [declaration.expression];
  }
  return fail(node);
}

export { captures, sdkCall };
