// Who imports whom in a tree, from each source's syntax tree, and what a change to some of its files reaches.

import ts from "typescript";
import { folderOf, withoutTrailingSlash } from "./folder-path.ts";
import { importPaths } from "./import-paths.ts";

/** Each file, relative to the root, mapped to the files that import it. */
type Importers = ReadonlyMap<string, ReadonlySet<string>>;

const UNRESOLVED_CODES: ReadonlySet<unknown> = new Set([
  "ERR_MODULE_NOT_FOUND",
  "ERR_PACKAGE_PATH_NOT_EXPORTED",
  "ERR_INVALID_MODULE_SPECIFIER",
  "ENOENT",
  "ENOTDIR",
]);

function isUnresolvedImport(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  return error.name === "ResolveMessage" || ("code" in error && UNRESOLVED_CODES.has(error.code));
}

/**
 * The file, relative to `root`, that `path` names when a file in `folder` imports it. Undefined when it names
 * nothing Bun can find, or a file outside the root or in node_modules: those are no edge.
 */
function importedFile(path: string, folder: string, root: string): string | undefined {
  let target: string;
  try {
    target = Bun.resolveSync(path, folder);
  } catch (error) {
    if (isUnresolvedImport(error)) {
      return undefined;
    }
    throw error;
  }
  if (!target.startsWith(`${root}/`) || target.includes("/node_modules/")) {
    return undefined;
  }
  return target.slice(root.length + 1);
}

/** Who imports whom among `sources`, each path resolved from its file's folder under `root`. */
async function importersAmong(root: string, sources: readonly string[]): Promise<Importers> {
  const texts = await Promise.all(sources.map((path) => Bun.file(`${root}/${path}`).text()));
  const importers = new Map<string, Set<string>>();
  for (const [index, importer] of sources.entries()) {
    const source = ts.createSourceFile(importer, texts[index] ?? "", {
      languageVersion: ts.ScriptTarget.Latest,
      jsDocParsingMode: ts.JSDocParsingMode.ParseNone,
    });
    const folder = folderOf(`${root}/${importer}`);
    const imported = importPaths(source)
      .map((path) => importedFile(path, folder, root))
      .filter((file) => file !== undefined);
    for (const file of imported) {
      const known = importers.get(file) ?? new Set<string>();
      known.add(importer);
      importers.set(file, known);
    }
  }
  return importers;
}

/** The files of a tree a change is followed through, relative to its root. */
interface TreeFiles {
  /** Every file whose imports are read. */
  readonly sources: readonly string[];
  readonly changed: readonly string[];
}

/** The `changed` paths and each of the `sources` in `tree` that imports one of them, directly or through others. */
export async function reachedBy(tree: string, { sources, changed }: TreeFiles): Promise<string[]> {
  const importers = await importersAmong(withoutTrailingSlash(tree), sources);
  const reached = new Set(changed);
  const queue = [...changed];
  let next = queue.pop();
  while (next !== undefined) {
    for (const importer of importers.get(next) ?? []) {
      if (!reached.has(importer)) {
        reached.add(importer);
        queue.push(importer);
      }
    }
    next = queue.pop();
  }
  return [...reached];
}
