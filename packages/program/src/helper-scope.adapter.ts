import ts from "typescript";
import type { Expr } from "./expr.policy.ts";

type Helper = ts.ArrowFunction | ts.FunctionDeclaration;
interface Library {
  readonly declarations: Map<string, Helper>;
  readonly exports: Map<string, Helper>;
  readonly scope: Map<string, Helper>;
}
type Resolve = (file: string, specifier: string) => { file: string; text: string } | undefined;
type HelperScope = (source: ts.SourceFile) => ReadonlyMap<string, Helper>;

function declared(library: Library, name: string, node: Helper, isExported: boolean): void {
  library.declarations.set(name, node);
  if (isExported) {
    library.exports.set(name, node);
  }
}

function addArrows(library: Library, statement: ts.VariableStatement, isExported: boolean): void {
  if (statement.declarationList.getFirstToken()?.kind === ts.SyntaxKind.ConstKeyword) {
    for (const entry of statement.declarationList.declarations) {
      if (ts.isIdentifier(entry.name) && entry.initializer && ts.isArrowFunction(entry.initializer)) {
        declared(library, entry.name.text, entry.initializer, isExported);
      }
    }
  }
}

function index(source: ts.SourceFile): Library {
  const library: Library = { declarations: new Map(), exports: new Map(), scope: new Map() };
  for (const statement of source.statements) {
    const isExported =
      ts.canHaveModifiers(statement) &&
      ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) === true;
    if (ts.isFunctionDeclaration(statement) && statement.name && statement.body) {
      declared(library, statement.name.text, statement, isExported);
    }
    if (ts.isVariableStatement(statement)) {
      addArrows(library, statement, isExported);
    }
  }
  return library;
}

function bindImports(library: Library, names: ts.NamedImports, target: Library): void {
  for (const entry of names.elements) {
    const helper = target.exports.get(entry.propertyName?.text ?? entry.name.text);
    if (helper && !entry.isTypeOnly) {
      library.scope.set(entry.name.text, helper);
    }
  }
}

/** Resolve only closed, statically named functions from the build's own module graph. */
function helperScope(resolve: Resolve): HelperScope {
  const libraries = new Map<string, Library>();
  function link(statement: ts.ImportDeclaration, library: Library): void {
    const names = statement.importClause?.namedBindings;
    if (
      !(names && ts.isNamedImports(names)) ||
      statement.importClause?.isTypeOnly === true ||
      !ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      return;
    }
    const imported = resolve(statement.getSourceFile().fileName, statement.moduleSpecifier.text);
    if (imported) {
      const target =
        libraries.get(imported.file) ??
        load(
          ts.createSourceFile(imported.file, imported.text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS),
        );
      bindImports(library, names, target);
    }
  }
  function load(source: ts.SourceFile): Library {
    const cached = libraries.get(source.fileName);
    if (cached) {
      return cached;
    }
    const library = index(source);
    libraries.set(source.fileName, library);
    for (const [name, helper] of library.declarations) {
      library.scope.set(name, helper);
    }
    for (const statement of source.statements) {
      if (ts.isImportDeclaration(statement)) {
        link(statement, library);
      }
    }
    return library;
  }
  return (source: ts.SourceFile): ReadonlyMap<string, Helper> => load(source).scope;
}
type Role = "on" | "reduce" | "spec";
interface Environment {
  readonly role: Role;
  readonly library: HelperScope;
  readonly active: readonly Helper[];
  readonly level: number;
  readonly budget: { remaining: number };
  readonly replies: Map<string, string>;
  readonly event?: string;
  readonly state?: string;
  readonly hasExplicitReads?: boolean;
  readonly reads: Set<string>;
  readonly sealed: Set<string>;
  readonly helpers: Readonly<Record<string, string>>;
  readonly locals: Map<string, Expr>;
  readonly signature: Map<string, ts.Expression>;
  readonly sdkAliases?: ReadonlyMap<string, string>;
  readonly sdkNamespaces?: ReadonlySet<string>;
  readonly staticProposals?: Map<string, string>;
  inspectCapture?(value: ts.Expression): void;
  lowerIntentHelper?(node: ts.CallExpression, env: Environment): string | undefined;
}

export type { Environment, Helper, HelperScope, Role };
export { helperScope };
