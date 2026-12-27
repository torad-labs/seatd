import ts from "typescript";

// A factory supplied in an author module may close over a parameter only
// when all references are direct calls with a literal at that position.
function literal(value: ts.Expression | undefined): boolean {
  return (
    value !== undefined &&
    (ts.isStringLiteral(value) ||
      ts.isNumericLiteral(value) ||
      value.kind === ts.SyntaxKind.TrueKeyword ||
      value.kind === ts.SyntaxKind.FalseKeyword ||
      value.kind === ts.SyntaxKind.NullKeyword)
  );
}

function uses(source: ts.SourceFile, name: ts.Identifier, index: number): number {
  let count = 0;
  function visit(node: ts.Node): void {
    if (ts.isIdentifier(node) && node !== name && node.text === name.text) {
      const call = node.parent;
      if (
        !ts.isCallExpression(call) ||
        call.expression !== node ||
        call.arguments.some(ts.isSpreadElement) ||
        !literal(call.arguments[index])
      ) {
        count = Number.NaN;
        return;
      }
      count += 1;
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return count;
}

function imports(source: ts.SourceFile, target: string, name: string, index: number): number {
  let count = 0;
  for (const statement of source.statements) {
    if (
      (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) &&
      statement.moduleSpecifier &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      statement.moduleSpecifier.text === target
    ) {
      if (!ts.isImportDeclaration(statement)) {
        return Number.NaN;
      }
      const names = statement.importClause?.namedBindings;
      if (!(names && ts.isNamedImports(names))) {
        return Number.NaN;
      }
      const match = names.elements.filter((entry) => (entry.propertyName ?? entry.name).text === name);
      count += match.reduce((total, entry) => total + uses(source, entry.name, index), 0);
    }
  }
  return count;
}

type PermittedArgument = (parameter: ts.ParameterDeclaration) => boolean;
function literalArguments(target: string, sources: ReadonlyMap<string, string>): PermittedArgument {
  return (parameter: ts.ParameterDeclaration): boolean => {
    const fn = parameter.parent;
    if (
      !(
        ts.isFunctionDeclaration(fn) &&
        fn.name &&
        ts.isSourceFile(fn.parent) &&
        ts.isIdentifier(parameter.name)
      ) ||
      parameter.dotDotDotToken
    ) {
      return false;
    }
    const index = fn.parameters.indexOf(parameter);
    let count = uses(fn.parent, fn.name, index);
    for (const [file, text] of sources) {
      if (file !== fn.parent.fileName && text.includes(target)) {
        const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
        count += imports(source, target, fn.name.text, index);
      }
    }
    return count > 0;
  };
}

export type { PermittedArgument };
export { literalArguments };
