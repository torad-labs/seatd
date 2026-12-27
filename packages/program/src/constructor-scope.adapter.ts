import ts from "typescript";

interface ConstructorScope {
  source(file: string): ts.SourceFile;
  declaration(name: ts.Identifier): ts.Declaration | undefined;
  references(name: ts.Identifier): readonly ts.Identifier[];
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
  const program = ts.createProgram(
    [...files.keys()],
    { noLib: true, noEmit: true, target: ts.ScriptTarget.Latest, module: ts.ModuleKind.ESNext },
    {
      getSourceFile: (file) => files.get(file),
      getDefaultLibFileName: () => "",
      writeFile: () => {
        throw new Error("Unexpected constructor emit");
      },
      getCurrentDirectory: () => "/",
      getCanonicalFileName: (file) => file,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => "\n",
      fileExists: (file) => files.has(file),
      readFile: (file) => sources.get(file),
      resolveModuleNameLiterals: (names, file) =>
        names.map(({ text }) => {
          const target = resolve(file, text);
          const resolvedModule =
            target && files.has(target)
              ? { resolvedFileName: target, extension: ts.Extension.Ts }
              : undefined;
          return { resolvedModule };
        }),
    },
  );

  function declaration(name: ts.Identifier): ts.Declaration | undefined {
    const checker = program.getTypeChecker();
    const symbol = ts.isShorthandPropertyAssignment(name.parent)
      ? checker.getShorthandAssignmentValueSymbol(name.parent)
      : checker.getSymbolAtLocation(name);
    if (!symbol) return;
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
  let indexed = false;
  function references(name: ts.Identifier): readonly ts.Identifier[] {
    if (!indexed) {
      for (const file of files.values()) index(file);
      indexed = true;
    }
    const target = declaration(name);
    return target ? (uses.get(target) ?? []) : [];
  }
  function source(file: string): ts.SourceFile {
    const ast = files.get(file);
    if (!ast) throw new Error("Missing author source: " + file);
    return ast;
  }
  return { source, declaration, references };
}

export type { ConstructorScope };
export { constructorScope };
