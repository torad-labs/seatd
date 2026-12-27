import ts from "typescript";

interface ConstructorScope {
  source(file: string): ts.SourceFile;
  declaration(name: ts.Identifier): ts.Declaration | undefined;
  helper(call: ts.CallExpression): ts.SignatureDeclaration | undefined;
  references(name: ts.Identifier): readonly ts.Identifier[];
}

function createChecker(
  sources: ReadonlyMap<string, string>,
  files: ReadonlyMap<string, ts.SourceFile>,
  resolve: (file: string, specifier: string) => string | undefined,
): ts.TypeChecker {
  return ts
    .createProgram(
      [...files.keys()],
      { noLib: true, noEmit: true, target: ts.ScriptTarget.Latest, module: ts.ModuleKind.ESNext },
      {
        getSourceFile: (file: string) => files.get(file),
        getDefaultLibFileName: () => "",
        writeFile: () => {
          throw new Error("Unexpected constructor emit");
        },
        getCurrentDirectory: () => "/",
        getCanonicalFileName: (file: string) => file,
        useCaseSensitiveFileNames: () => true,
        getNewLine: () => "\n",
        fileExists: (file: string) => files.has(file),
        readFile: (file: string) => sources.get(file),
        resolveModuleNameLiterals: (names: readonly ts.StringLiteralLike[], file: string) =>
          names.map(({ text }) => {
            const target = resolve(file, text);
            if (target === undefined || target === "" || !files.has(target)) {
              return { resolvedModule: undefined };
            }
            return { resolvedModule: { resolvedFileName: target, extension: ts.Extension.Ts } };
          }),
      },
    )
    .getTypeChecker();
}

// Bind only the source already loaded by the authoring project. No filesystem
// lookup, declaration libraries, diagnostics, emission or execution.
function constructorScope(
  sources: ReadonlyMap<string, string>,
  resolve: (file: string, specifier: string) => string | undefined,
): ConstructorScope {
  const files = new Map<string, ts.SourceFile>();
  for (const [file, text] of sources) {
    files.set(file, ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS));
  }
  const checker = createChecker(sources, files, resolve);

  function declaration(name: ts.Identifier): ts.Declaration | undefined {
    let symbol: ts.Symbol | undefined;
    if (ts.isShorthandPropertyAssignment(name.parent)) {
      symbol = checker.getShorthandAssignmentValueSymbol(name.parent);
    } else {
      symbol = checker.getSymbolAtLocation(name);
    }
    if (!symbol) {
      return;
    }
    const original = symbol.declarations?.[0];
    if (
      original &&
      (ts.isImportSpecifier(original) ||
        ts.isNamespaceImport(original) ||
        ts.isImportClause(original) ||
        ts.isExportSpecifier(original))
    ) {
      return checker.getAliasedSymbol(symbol).valueDeclaration ?? original;
    }
    return symbol.valueDeclaration ?? original;
  }
  const uses = new Map<ts.Declaration, ts.Identifier[]>();
  function index(node: ts.Node): void {
    if (ts.isIdentifier(node)) {
      const target = declaration(node);
      if (target) {
        const entries = uses.get(target) ?? [];
        entries.push(node);
        uses.set(target, entries);
      }
    }
    ts.forEachChild(node, index);
  }
  let isIndexed = false;
  function references(name: ts.Identifier): readonly ts.Identifier[] {
    if (!isIndexed) {
      for (const file of files.values()) {
        index(file);
      }
      isIndexed = true;
    }
    const target = declaration(name);
    if (!target) {
      return [];
    }
    return uses.get(target) ?? [];
  }
  function source(file: string): ts.SourceFile {
    const ast = files.get(file);
    if (!ast) {
      throw new Error(`Missing author source: ${file}`);
    }
    return ast;
  }
  function helper(call: ts.CallExpression): ts.SignatureDeclaration | undefined {
    return resolved(checker, call);
  }
  return { source, declaration, references, helper };
}

function resolved(checker: ts.TypeChecker, call: ts.CallExpression): ts.SignatureDeclaration | undefined {
  const target = checker.getResolvedSignature(call)?.declaration;
  if (target && !ts.isJSDocSignature(target)) {
    return target;
  }
}

export type { ConstructorScope };
export { constructorScope };
