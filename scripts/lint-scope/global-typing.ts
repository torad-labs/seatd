// How a source file types files that never import it, read by TypeScript's own parser. A change to such a
// file moves what files that never import it are held to, so Biome lints the whole tree for it.

import ts from "typescript";

/** A JavaScript file. */
const JAVASCRIPT_FILE = /\.[cm]?jsx?$/u;

/**
 * Whether a file with no import or export may declare a global. In TypeScript, any statement but an expression or
 * an empty one may, since a `var` in a block reaches the script's top. In JavaScript, an expression may too, as
 * `this.seat = 1` does at a script's top, and so may a comment, as a JSDoc `@typedef` does in a file with no
 * statement at all. So a JavaScript file that holds anything but blank text counts. One TypeScript's binder reads as
 * a CommonJS module, whose declarations stay its own, counts too: which `require` and `exports` uses make one is the
 * binder's own rule, which two reviews found mirrored wrong, and the tree holds no JavaScript source for it to spare.
 */
function mayDeclareGlobals(source: ts.SourceFile): boolean {
  if (JAVASCRIPT_FILE.test(source.fileName)) {
    return source.text.trim() !== "";
  }
  return source.statements.some(
    (statement) => !(ts.isExpressionStatement(statement) || ts.isEmptyStatement(statement)),
  );
}

/** How a source file types files that never import it. */
export type GlobalTyping =
  | "holds a reference directive"
  | "has no import or export, so its declarations may be global"
  | "holds an ambient declaration";

/**
 * A declaration file, which types files that never import it: `.d.ts`, `.d.mts` or `.d.cts`, or a `.ts` file
 * whose name holds `.d.`, such as `styles.d.css.ts`, as TypeScript's `getDeclarationFileExtension` has it.
 */
export const DECLARATION_FILE = /\.d\.(?:[cm]?ts|[^/]*\.ts)$/u;

/** A source file: its path and its text. */
export interface SourceText {
  readonly path: string;
  readonly text: string;
}

/**
 * `file` parsed by TypeScript, the one parse every reading of a source shares. Nothing that reads the tree reads a
 * JSDoc comment, so none is parsed. A reference directive is a comment pragma, read either way.
 */
export function parsedSource(file: SourceText): ts.SourceFile {
  return ts.createSourceFile(file.path, file.text, {
    languageVersion: ts.ScriptTarget.Latest,
    jsDocParsingMode: ts.JSDocParsingMode.ParseNone,
  });
}

/**
 * How the source file types files that never import it, or undefined when it types only its importers.
 * TypeScript's parser reads it, so the words in a string or a comment are no declaration, and a declaration is
 * one wherever it sits on its line.
 * - A `/// <reference>` directive brings types or files into every file's program.
 * - A file with no import or export that declares anything may be a script, whose every declaration is global.
 *   Whether it is depends on its config and its name. It is counted whatever they say: under the
 *   `moduleDetection: "force"` every config here inherits it is a module, so this lints more than it must, and
 *   only for such a file, of which the tree has none. See `mayDeclareGlobals` for what declares.
 * - In a module, `declare global` and `declare module "name"` reach other files, and a namespace stays the
 *   module's own.
 */
export function globalTyping(source: ts.SourceFile): GlobalTyping | undefined {
  const directives =
    source.referencedFiles.length +
    source.typeReferenceDirectives.length +
    source.libReferenceDirectives.length;
  if (directives > 0) {
    return "holds a reference directive";
  }
  if (!ts.isExternalModule(source)) {
    if (mayDeclareGlobals(source)) {
      return "has no import or export, so its declarations may be global";
    }
    return undefined;
  }
  // `declare global` is named `global`. So is a namespace named `global`, which stays the module's own and
  // costs only a whole-tree lint.
  const isAmbient = source.statements.some(
    (statement) =>
      ts.isModuleDeclaration(statement) &&
      (ts.isStringLiteral(statement.name) || statement.name.text === "global"),
  );
  if (isAmbient) {
    return "holds an ambient declaration";
  }
  return undefined;
}
