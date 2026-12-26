import { dirMtimeOf, entriesOf, statOf, textOf } from "./agy-file.adapter.ts";
import { CATALOG_DIR, serverDirOf } from "./agy-paths.policy.ts";
import type { CatalogFiles, CatalogToolFile, Files } from "./agy-state.types.ts";

/* The files `agy` keeps of the MCP servers it connected: a folder for each server, and in it a file for each tool. */

async function readTool(
  files: Files,
  relative: string,
  entry: string,
  isDescribed: boolean,
): Promise<CatalogToolFile | undefined> {
  const path = await files.path(`${relative}/${entry}`);
  const stat = await statOf(path);
  if (stat === undefined) {
    return undefined;
  }
  let text: string | undefined;
  if (isDescribed) {
    text = await textOf(path);
  }
  return { name: entry.slice(0, -".json".length), size: stat.size, mtimeMs: stat.mtimeMs, text };
}

async function catalogOf(
  files: Files,
  server: string,
  isDescribed: boolean,
): Promise<CatalogFiles | undefined> {
  const relative = serverDirOf(server);
  const dir = await files.path(relative);
  if (relative === undefined || dir === undefined) {
    return undefined;
  }
  const mtimeMs = await dirMtimeOf(dir);
  if (mtimeMs === undefined) {
    return undefined;
  }
  const names = await entriesOf(dir, "*.json");
  const entries = await Promise.all(names.map((name) => readTool(files, relative, name, isDescribed)));
  return { mtimeMs, tools: entries.filter((entry) => entry !== undefined) };
}

async function catalogServersOf(files: Files): Promise<readonly string[]> {
  const names = await entriesOf(await files.path(CATALOG_DIR), "*");
  const catalogs = await Promise.all(names.map((name) => catalogOf(files, name, false)));
  return names.filter((_name, index) => (catalogs[index]?.tools.length ?? 0) > 0).sort();
}

export { catalogOf, catalogServersOf };
