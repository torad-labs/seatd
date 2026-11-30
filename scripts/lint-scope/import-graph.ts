// Who imports whom in a tree, from each source's syntax tree, read once and shared by every step that asks of the
// file: the module paths it names, and how it types files that never import it.

import { type GlobalTyping, globalTyping, parsedSource } from "./global-typing.ts";
import { importPaths } from "./import-paths.ts";
import { folderOf, type TreeTexts } from "./tree-texts.ts";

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

/** What one source's syntax tree tells: the module paths it names, and how it types files that never import it. */
interface SourceReading {
  readonly paths: readonly string[];
  readonly typing: GlobalTyping | undefined;
}

/** A file Biome reads whose imports carry types. */
export const SOURCE_FILE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/u;

/** Each source, relative to the root, mapped to what its syntax tree tells. */
export type Readings = ReadonlyMap<string, SourceReading>;

/**
 * Each of `sources` read once: parsed by TypeScript, with what its syntax tree tells kept and the tree let go, so every
 * step that asks of a file shares its one parse, and no tree is held while the scope is drawn. The import paths count
 * type-only imports, the edges a widened union travels through, which Bun.Transpiler.scanImports drops.
 */
export async function readingsOf(tree: TreeTexts, sources: readonly string[]): Promise<Readings> {
  const read = sources.filter((path) => SOURCE_FILE.test(path));
  const texts = await Promise.all(read.map((path) => tree.text(path)));
  const readings = new Map<string, SourceReading>();
  for (const [index, path] of read.entries()) {
    const source = parsedSource({ path, text: texts[index] ?? "" });
    readings.set(path, { paths: importPaths(source), typing: globalTyping(source) });
  }
  return readings;
}

/** Who imports whom among the sources `readings` holds, each path resolved from its file's folder under `root`. */
export function importersAmong(root: string, readings: Readings): Importers {
  const importers = new Map<string, Set<string>>();
  for (const [importer, reading] of readings) {
    const folder = folderOf(`${root}/${importer}`);
    const imported = reading.paths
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

/** `changed` and every file that imports one of them through `importers`, directly or through others. */
export function reaching(importers: Importers, changed: readonly string[]): string[] {
  const scope = new Set(changed);
  const queue = [...changed];
  let next = queue.pop();
  while (next !== undefined) {
    for (const importer of importers.get(next) ?? []) {
      if (!scope.has(importer)) {
        scope.add(importer);
        queue.push(importer);
      }
    }
    next = queue.pop();
  }
  return [...scope];
}
