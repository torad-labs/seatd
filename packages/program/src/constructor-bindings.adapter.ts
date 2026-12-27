import ts from "typescript";
import { factoryArguments, immutable } from "./constructor-arguments.adapter.ts";
import type { ConstructorScope } from "./constructor-scope.adapter.ts";
import { actionBuilder, sdkName } from "./constructor-sdk.adapter.ts";
import { fail, unwrap } from "./lower-expression.adapter.ts";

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
  const service = node.expression;
  if (!ts.isIdentifier(service)) {
    return false;
  }
  const declaration = scope.declaration(service);
  if (!(declaration && ts.isVariableDeclaration(declaration) && declaration.initializer)) {
    return false;
  }
  const value = unwrap(declaration.initializer);
  if (!ts.isCallExpression(value)) {
    return false;
  }
  const builder = sdkName(value.expression, scope);
  if (node.name.text === "from") {
    return actionBuilder(builder);
  }
  return builder === "service";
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
  return fail(node);
}

export { captures, sdkCall };
