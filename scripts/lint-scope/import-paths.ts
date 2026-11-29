// The module paths a source file names, read by TypeScript's own parser, which the lint scope resolves into the
// files a change reaches. A text match missed a path holding the other quote and a comment before an import's
// parenthesis, and `ts.preProcessFile` misses `export * as name from`, so the file's syntax tree is read whole.

import ts from "typescript";

/** The text of a string literal, `"…"`, `'…'` or a backquoted one with no substitution, or undefined for any other node. */
function literalText(node: ts.Node | undefined): string | undefined {
  if (node !== undefined && ts.isStringLiteralLike(node)) {
    return node.text;
  }
  return undefined;
}

/** Whether `call` loads a module: a dynamic `import()` or a CommonJS `require()`. */
function isLoadCall(call: ts.CallExpression): boolean {
  return (
    call.expression.kind === ts.SyntaxKind.ImportKeyword ||
    (ts.isIdentifier(call.expression) && call.expression.text === "require")
  );
}

/**
 * The module path `node` names, or undefined when it names none: an import or a re-export, type-only ones included, an
 * `import x = require()`, a dynamic import or a require given a plain string, an import type, and a module
 * declaration, which in a module augments the module it names. A path built at run time, from a template with a
 * substitution, is none, since TypeScript types what such an import loads as any, so it moves nothing Biome checks.
 */
function pathNamed(node: ts.Node): string | undefined {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
    return literalText(node.moduleSpecifier);
  }
  if (ts.isExternalModuleReference(node)) {
    return literalText(node.expression);
  }
  if (ts.isCallExpression(node) && isLoadCall(node)) {
    return literalText(node.arguments[0]);
  }
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
    return literalText(node.argument.literal);
  }
  if (ts.isModuleDeclaration(node)) {
    return literalText(node.name);
  }
  return undefined;
}

/** A reference directive's path as an import would name it: TypeScript reads it from the file's folder however written. */
function fromFolder(path: string): string {
  if (path.startsWith(".") || path.startsWith("/")) {
    return path;
  }
  return `./${path}`;
}

/**
 * The module paths the parsed `source` names, each where it is written, and the paths of its reference directives. A
 * string or a comment that only looks like an import is no path. JSDoc's `@import` is not read, and no source in the
 * tree has one.
 */
export function importPaths(source: ts.SourceFile): string[] {
  const paths = source.referencedFiles.map((reference) => fromFolder(reference.fileName));
  const visit = (node: ts.Node): void => {
    const named = pathNamed(node);
    if (named !== undefined) {
      paths.push(named);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return paths;
}
