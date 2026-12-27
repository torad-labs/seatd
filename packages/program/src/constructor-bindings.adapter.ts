import ts from "typescript";
import { immutable, literalArguments } from "./constructor-arguments.adapter.ts";
import type { ConstructorScope } from "./constructor-scope.adapter.ts";
import { expr } from "./expr.policy.ts";
import { fail, unwrap } from "./lower-expression.adapter.ts";

function sdkName(node: ts.Expression, scope: ConstructorScope): string | undefined {
  const path: string[] = [];
  let root = node;
  while (ts.isPropertyAccessExpression(root)) {
    path.unshift(root.name.text);
    root = root.expression;
  }
  if (!ts.isIdentifier(root)) {
    return;
  }
  const entry = scope.declaration(root);
  if (!(entry && (ts.isImportSpecifier(entry) || ts.isNamespaceImport(entry)))) {
    return;
  }
  const statement = ts.findAncestor(entry, ts.isImportDeclaration);
  if (!(statement && ts.isStringLiteral(statement.moduleSpecifier))) {
    return;
  }
  if (ts.isImportSpecifier(entry)) {
    path.unshift((entry.propertyName ?? entry.name).text);
  }
  return sdkMember(statement.moduleSpecifier.text, path);
}

function actionBuilder(name: string | undefined): boolean {
  return name === "callerAction" || name === "programAction";
}

function sdkMember(specifier: string, path: readonly string[]): string | undefined {
  const [base, method] = path;
  if (
    specifier === "@seatd/program/expr" &&
    base === "expr" &&
    path.length === 2 &&
    method &&
    Object.hasOwn(expr, method)
  ) {
    return base;
  }
  if (!["@seatd/program", "@seatd/program/program", "@seatd/program/capabilities"].includes(specifier)) {
    return;
  }
  if (path.length === 1 && (base === "port" || actionBuilder(base))) {
    return base;
  }
  if (
    base === "cap" &&
    path.length === 2 &&
    method &&
    ["service", "program", "stream", "endpoint"].includes(method)
  ) {
    return method;
  }
}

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

function capture(node: ts.Identifier, scope: ConstructorScope): ts.Expression | undefined {
  const { parent } = node;
  if ((ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent)) && parent.name === node) {
    return;
  }
  const member = namespaceValue(node, scope);
  if (member) {
    return member;
  }
  const declaration = scope.declaration(node);
  if (!declaration && node.text === "undefined") {
    return;
  }
  if (!declaration) {
    return fail(node);
  }
  immutable(node, scope);
  if (ts.isParameter(declaration) && literalArguments(declaration, scope.references)) {
    return;
  }
  if (ts.isVariableDeclaration(declaration)) {
    return initializer(declaration, node);
  }
  return fail(node);
}

export { capture, sdkCall };
