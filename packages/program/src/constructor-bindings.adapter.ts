import ts from "typescript";
import { expr } from "./expr.policy.ts";
import { fail } from "./lower-expression.adapter.ts";

function binds(name: ts.BindingName, key: string): boolean {
  if (ts.isIdentifier(name)) return name.text === key;
  return name.elements.some((entry) => ts.isBindingElement(entry) && binds(entry.name, key));
}

function imported(
  statement: ts.ImportDeclaration,
  key: string,
): ts.ImportSpecifier | ts.NamespaceImport | undefined {
  const names = statement.importClause?.namedBindings;
  if (!names) return;
  if (ts.isNamedImports(names)) return names.elements.find((item) => item.name.text === key);
  return names.name.text === key ? names : undefined;
}

function constant(list: ts.VariableDeclarationList, node: ts.Identifier): ts.Expression | undefined {
  const declaration = list.declarations.find((item) => binds(item.name, node.text));
  if (!declaration) return;
  if (
    !(
      ts.isIdentifier(declaration.name) &&
      declaration.initializer &&
      list.getFirstToken()?.kind === ts.SyntaxKind.ConstKeyword
    )
  )
    fail(node);
  return declaration.initializer;
}

function local(
  scope: ts.SourceFile | ts.Block,
  node: ts.Identifier,
): ts.Expression | ts.ImportSpecifier | ts.NamespaceImport | undefined {
  for (const statement of scope.statements) {
    if (ts.isImportDeclaration(statement)) {
      const entry = imported(statement, node.text);
      if (entry) return entry;
    }
    if (ts.isVariableStatement(statement)) {
      const value = constant(statement.declarationList, node);
      if (value) return value;
    }
    if (
      (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) &&
      statement.name?.text === node.text
    )
      fail(node);
  }
}

function binding(
  node: ts.Identifier,
): ts.Expression | ts.ImportSpecifier | ts.NamespaceImport | ts.ParameterDeclaration {
  for (let scope: ts.Node | undefined = node.parent; scope; scope = scope.parent) {
    if (ts.isBlock(scope) || ts.isSourceFile(scope)) {
      const value = local(scope, node);
      if (value) return value;
    }
    if (ts.isFunctionLike(scope)) {
      const parameter = scope.parameters.find((item) => binds(item.name, node.text));
      if (parameter) return parameter;
    }
  }
  return fail(node);
}

function expressionCall(node: ts.Expression): boolean {
  if (!(ts.isPropertyAccessExpression(node) && Object.hasOwn(expr, node.name.text))) return false;
  const base = node.expression;
  const namespace = ts.isPropertyAccessExpression(base) && base.name.text === "expr";
  const root = namespace ? base.expression : base;
  if (!ts.isIdentifier(root)) return false;
  const value = binding(root);
  if (!(ts.isImportSpecifier(value) || ts.isNamespaceImport(value))) return false;
  const statement = ts.findAncestor(value, (ancestor) => ts.isImportDeclaration(ancestor));
  if (!(statement && ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)))
    return false;
  if (statement.moduleSpecifier.text !== "@seatd/program/expr") return false;
  return ts.isImportSpecifier(value)
    ? !namespace && (value.propertyName ?? value.name).text === "expr"
    : namespace;
}

function capture(node: ts.Identifier): ts.Expression | undefined {
  const { parent } = node;
  if (
    node.text === "undefined" ||
    ((ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent)) && parent.name === node)
  )
    return;
  const value = binding(node);
  if (ts.isParameter(value)) return value.initializer;
  if (ts.isImportSpecifier(value) || ts.isNamespaceImport(value)) return fail(node);
  return value;
}

export { capture, expressionCall };
