import ts from "typescript";
import type { PermittedArgument } from "./constructor-arguments.adapter.ts";
import { expr } from "./expr.policy.ts";
import { fail } from "./lower-expression.adapter.ts";

function binds(name: ts.BindingName, key: string): boolean {
  if (ts.isIdentifier(name)) {
    return name.text === key;
  }
  return name.elements.some((entry) => ts.isBindingElement(entry) && binds(entry.name, key));
}

function imported(
  statement: ts.ImportDeclaration,
  key: string,
): ts.ImportSpecifier | ts.NamespaceImport | undefined {
  const names = statement.importClause?.namedBindings;
  if (!names) {
    return;
  }
  if (ts.isNamedImports(names)) {
    return names.elements.find((entry) => entry.name.text === key);
  }
  if (names.name.text === key) {
    return names;
  }
}

function constant(list: ts.VariableDeclarationList, node: ts.Identifier): ts.Expression | undefined {
  const declaration = list.declarations.find((entry) => binds(entry.name, node.text));
  if (declaration === undefined) {
    return;
  }
  if (
    !(
      ts.isIdentifier(declaration.name) &&
      declaration.initializer &&
      list.getFirstToken()?.kind === ts.SyntaxKind.ConstKeyword
    )
  ) {
    fail(node);
  }
  return declaration.initializer;
}

function local(
  scope: ts.SourceFile | ts.Block,
  node: ts.Identifier,
): ts.Expression | ts.ImportSpecifier | ts.NamespaceImport | undefined {
  for (const statement of scope.statements) {
    if (ts.isImportDeclaration(statement)) {
      const entry = imported(statement, node.text);
      if (entry) {
        return entry;
      }
    }
    if (ts.isVariableStatement(statement)) {
      const value = constant(statement.declarationList, node);
      if (value) {
        return value;
      }
    }
    if (
      (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) &&
      statement.name?.text === node.text
    ) {
      fail(node);
    }
  }
}

function binding(
  node: ts.Identifier,
): ts.Expression | ts.ImportSpecifier | ts.NamespaceImport | ts.ParameterDeclaration {
  for (let scope: ts.Node | undefined = node.parent; scope; scope = scope.parent) {
    if (ts.isBlock(scope) || ts.isSourceFile(scope)) {
      const value = local(scope, node);
      if (value) {
        return value;
      }
    }
    if (ts.isFunctionLike(scope)) {
      const parameter = scope.parameters.find((entry) => binds(entry.name, node.text));
      if (parameter) {
        return parameter;
      }
    }
  }
  return fail(node);
}

function expressionImport(root: ts.Expression, isNamespace: boolean): boolean {
  if (!ts.isIdentifier(root)) {
    return false;
  }
  const value = binding(root);
  if (!(ts.isImportSpecifier(value) || ts.isNamespaceImport(value))) {
    return false;
  }
  const statement = ts.findAncestor(value, ts.isImportDeclaration);
  if (
    !(
      statement &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      statement.moduleSpecifier.text === "@seatd/program/expr"
    )
  ) {
    return false;
  }
  if (ts.isImportSpecifier(value)) {
    return !isNamespace && (value.propertyName ?? value.name).text === "expr";
  }
  return isNamespace;
}

function expressionCall(node: ts.Expression): boolean {
  if (!(ts.isPropertyAccessExpression(node) && Object.hasOwn(expr, node.name.text))) {
    return false;
  }
  const base = node.expression;
  if (ts.isPropertyAccessExpression(base) && base.name.text === "expr") {
    return expressionImport(base.expression, true);
  }
  return expressionImport(base, false);
}

function capture(node: ts.Identifier, permitted?: PermittedArgument): ts.Expression | undefined {
  const { parent } = node;
  if (
    node.text === "undefined" ||
    ((ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent)) && parent.name === node)
  ) {
    return;
  }
  const value = binding(node);
  // A default is not proof of the value supplied by a caller.
  if (ts.isParameter(value)) {
    if (permitted?.(value) === true) {
      return;
    }
    return fail(node);
  }
  if (ts.isImportSpecifier(value) || ts.isNamespaceImport(value)) {
    return fail(node);
  }
  return value;
}

export { capture, expressionCall };
