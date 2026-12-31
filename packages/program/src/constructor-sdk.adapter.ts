import ts from "typescript";
import type { ConstructorScope } from "./constructor-scope.adapter.ts";
import { expr } from "./expr.policy.ts";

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
  if (
    path.length === 1 &&
    (base === "port" ||
      actionBuilder(base) ||
      base === "instantiate" ||
      base === "tsProposal" ||
      base === "batchFrom" ||
      base === "serializeProposal")
  ) {
    return base;
  }
  if (
    base === "cap" &&
    path.length === 2 &&
    method &&
    ["service", "program", "agent", "subprogram", "stream", "endpoint"].includes(method)
  ) {
    return method;
  }
}

export { actionBuilder, sdkName };
