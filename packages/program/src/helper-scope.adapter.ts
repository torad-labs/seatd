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

function declared(library: Library, name: string, node: Helper, exported: boolean): void {
  library.declarations.set(name, node);
  if (exported) library.exports.set(name, node);
}

function index(source: ts.SourceFile): Library {
  const library: Library = { declarations: new Map(), exports: new Map(), scope: new Map() };
  for (const statement of source.statements) {
    const exported =
      ts.canHaveModifiers(statement) &&
      ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) === true;
    if (ts.isFunctionDeclaration(statement) && statement.name && statement.body) {
      declared(library, statement.name.text, statement, exported);
    }
    if (
      ts.isVariableStatement(statement) &&
      statement.declarationList.getFirstToken()?.kind === ts.SyntaxKind.ConstKeyword
    ) {
      for (const entry of statement.declarationList.declarations) {
        if (ts.isIdentifier(entry.name) && entry.initializer && ts.isArrowFunction(entry.initializer))
          declared(library, entry.name.text, entry.initializer, exported);
      }
    }
  }
  return library;
}

/** Resolve only closed, statically named functions from the build's own module graph. */
function helperScope(resolve: Resolve): HelperScope {
  const libraries = new Map<string, Library>();
  function load(source: ts.SourceFile): Library {
    const cached = libraries.get(source.fileName);
    if (cached) return cached;
    const library = index(source);
    libraries.set(source.fileName, library);
    for (const [name, helper] of library.declarations) library.scope.set(name, helper);
    for (const statement of source.statements) {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
      const names = statement.importClause?.namedBindings;
      if (!names || !ts.isNamedImports(names) || statement.importClause?.isTypeOnly) continue;
      const imported = resolve(source.fileName, statement.moduleSpecifier.text);
      if (!imported) continue;
      const target =
        libraries.get(imported.file) ??
        load(
          ts.createSourceFile(imported.file, imported.text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS),
        );
      for (const item of names.elements) {
        if (item.isTypeOnly) continue;
        const helper = target.exports.get(item.propertyName?.text ?? item.name.text);
        if (helper) library.scope.set(item.name.text, helper);
      }
    }
    return library;
  }
  return (source) => load(source).scope;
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
  readonly reads: Set<string>;
  readonly sealed: Set<string>;
  readonly helpers: Readonly<Record<string, string>>;
  readonly locals: Map<string, Expr>;
  readonly signature: Map<string, ts.Expression>;
}
export type { Helper, HelperScope, Environment, Role };
export { helperScope };
