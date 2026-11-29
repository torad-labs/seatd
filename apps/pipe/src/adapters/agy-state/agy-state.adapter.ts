import {
  entriesOf,
  sliceOf,
  statOf,
  type TranscriptRange,
  type TranscriptSlice,
  type TranscriptStat,
  textOf,
} from "./agy-file.adapter.ts";
import {
  type AgyReadMode,
  type AgyRuleName,
  agyRootOf,
  BRAIN_DIR,
  CATALOG_DIR,
  FULL_TRANSCRIPT_NAME,
  isSessionId,
  isWithinRoot,
  logsDirOf,
  MCP_CONFIG,
  pathUnderRoot,
  ruleRelativeOf,
  SUMMARIES_DB,
  serverDirOf,
  TRANSCRIPT_NAME,
} from "./agy-paths.policy.ts";

type ResolvePath = (path: string) => Promise<string | undefined>;

interface TranscriptWatch {
  close(): void;
}

interface WatchTranscriptOptions {
  onEvent(): void;
  onError(): void;
}

interface WatchFileOptions extends WatchTranscriptOptions {
  readonly dirPath: string;
  readonly fileName: string;
}

interface StateOptions {
  readonly home: string | undefined;
  readonly mode: AgyReadMode;
  readonly resolvePath: ResolvePath;
  statFile(path: string): TranscriptStat | undefined;
  watchFile(options: WatchFileOptions): TranscriptWatch | undefined;
}

interface CatalogToolFile {
  readonly name: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly text: string | undefined;
}

interface RuleFile {
  readonly path: string;
  readonly text: string;
}

interface AgyState {
  readonly canRead: boolean;
  readTranscript(id: string, range: TranscriptRange): Promise<TranscriptSlice | undefined>;
  readFullTranscriptTail(id: string, length: number): Promise<TranscriptSlice | undefined>;
  statTranscript(id: string): Promise<TranscriptStat | undefined>;
  watchTranscript(id: string, callbacks: WatchTranscriptOptions): Promise<TranscriptWatch | undefined>;
  listTranscriptIds(): Promise<readonly string[]>;
  readCatalog(server: string, isDescribed: boolean): Promise<CatalogFiles | undefined>;
  listCatalogServers(): Promise<readonly string[]>;
  readMcpConfig(overridePath?: string): Promise<string | undefined>;
  ruleRealPath(name: AgyRuleName): Promise<string | undefined>;
  readRule(name: AgyRuleName): Promise<RuleFile | undefined>;
  resolveOutside(path: string): Promise<string | undefined>;
}

interface Files {
  path(relative: string | undefined): Promise<string | undefined>;
  isAgyPath(path: string): Promise<boolean>;
}

function filesOf(home: string | undefined, resolvePath: ResolvePath): Files {
  let logicalRoot: string | undefined;
  if (home !== undefined && home.length > 0) {
    logicalRoot = agyRootOf(home);
  }
  let homeRootTask: Promise<string | undefined> | undefined;
  function homeRoot(): Promise<string | undefined> {
    if (home === undefined || home.length === 0) {
      return Promise.resolve(undefined);
    }
    homeRootTask ??= resolvePath(home).then((resolved) => {
      if (resolved !== undefined) {
        return agyRootOf(resolved);
      }
    });
    return homeRootTask;
  }
  async function realRoot(): Promise<string | undefined> {
    if (logicalRoot === undefined) {
      return undefined;
    }
    return (await resolvePath(logicalRoot)) ?? (await homeRoot()) ?? logicalRoot;
  }
  return {
    async path(relative: string | undefined): Promise<string | undefined> {
      if (relative === undefined) {
        return undefined;
      }
      const root = await realRoot();
      if (root === undefined) {
        return undefined;
      }
      // Require the canonical path to still name this exact allowlisted entry.
      // A symlink may not redirect even to a different entry inside agy's tree.
      const expected = pathUnderRoot(root, relative);
      if ((await resolvePath(expected)) === expected) {
        return expected;
      }
      return undefined;
    },
    async isAgyPath(path: string): Promise<boolean> {
      return (
        isWithinRoot(path, logicalRoot) ||
        isWithinRoot(path, await homeRoot()) ||
        isWithinRoot(path, await realRoot())
      );
    },
  };
}

function transcriptRelative(id: string, name: string): string | undefined {
  const dir = logsDirOf(id);
  if (dir === undefined) {
    return undefined;
  }
  return `${dir}/${name}`;
}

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

interface CatalogFiles {
  readonly mtimeMs: number;
  readonly tools: readonly CatalogToolFile[];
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
  const stat = await Bun.file(dir)
    .stat()
    .catch(() => undefined);
  if (!stat?.isDirectory()) {
    return undefined;
  }
  const names = await entriesOf(dir, "*.json");
  const entries = await Promise.all(names.map((name) => readTool(files, relative, name, isDescribed)));
  return { mtimeMs: stat.mtimeMs, tools: entries.filter((entry) => entry !== undefined) };
}

async function catalogServersOf(files: Files): Promise<readonly string[]> {
  const names = await entriesOf(await files.path(CATALOG_DIR), "*");
  const catalogs = await Promise.all(names.map((name) => catalogOf(files, name, false)));
  return names.filter((_name, index) => (catalogs[index]?.tools.length ?? 0) > 0).sort();
}

async function resolveOutside(
  files: Files,
  options: StateOptions,
  path: string,
): Promise<string | undefined> {
  if (await files.isAgyPath(path)) {
    return undefined;
  }
  const resolved = await options.resolvePath(path);
  if (resolved === undefined || (await files.isAgyPath(resolved))) {
    return undefined;
  }
  return resolved;
}

async function readConfig(
  files: Files,
  options: StateOptions,
  overridePath?: string,
): Promise<string | undefined> {
  if (overridePath === undefined) {
    return textOf(await files.path(MCP_CONFIG));
  }
  const outside = await resolveOutside(files, options, overridePath);
  if (outside !== undefined) {
    return textOf(outside);
  }
  // An override inside the tree is allowed only for the designated config and only in session mode.
  const permitted = await files.path(MCP_CONFIG);
  if (permitted !== undefined && (await options.resolvePath(overridePath)) === permitted) {
    return textOf(permitted);
  }
  return undefined;
}

function sessionFilesOf(live: Files, canRead: boolean): Files {
  if (canRead) {
    return live;
  }
  return { path: () => Promise.resolve(undefined), isAgyPath: live.isAgyPath };
}

async function watchTranscript(
  id: string,
  deps: { readonly callbacks: WatchTranscriptOptions; readonly files: Files; readonly options: StateOptions },
): Promise<TranscriptWatch | undefined> {
  const { callbacks, files, options } = deps;
  const dirPath = await files.path(logsDirOf(id));
  if (dirPath === undefined) {
    return undefined;
  }
  const expected = `${dirPath}/${TRANSCRIPT_NAME}`;
  const resolved = await options.resolvePath(expected);
  if (resolved !== undefined && resolved !== expected) {
    return undefined;
  }
  return options.watchFile({ ...callbacks, dirPath, fileName: TRANSCRIPT_NAME });
}

function createAgyState(options: StateOptions): AgyState {
  const live = filesOf(options.home, options.resolvePath);
  const canRead = options.mode === "session" && Boolean(options.home);
  const files = sessionFilesOf(live, canRead);
  const transcriptPath = (id: string): Promise<string | undefined> =>
    files.path(transcriptRelative(id, TRANSCRIPT_NAME));
  return {
    canRead,
    async readTranscript(id: string, range: TranscriptRange): Promise<TranscriptSlice | undefined> {
      return sliceOf(await transcriptPath(id), range);
    },
    async readFullTranscriptTail(id: string, length: number): Promise<TranscriptSlice | undefined> {
      return sliceOf(await files.path(transcriptRelative(id, FULL_TRANSCRIPT_NAME)), { tail: length });
    },
    async statTranscript(id: string): Promise<TranscriptStat | undefined> {
      const path = await transcriptPath(id);
      if (path !== undefined) {
        return options.statFile(path);
      }
    },
    watchTranscript: (id: string, callbacks: WatchTranscriptOptions): Promise<TranscriptWatch | undefined> =>
      watchTranscript(id, { callbacks, files, options }),
    async listTranscriptIds(): Promise<readonly string[]> {
      return (await entriesOf(await files.path(BRAIN_DIR), "*")).filter(isSessionId);
    },
    readCatalog: (server: string, isDescribed: boolean): Promise<CatalogFiles | undefined> =>
      catalogOf(files, server, isDescribed),
    listCatalogServers: (): Promise<readonly string[]> => catalogServersOf(files),
    readMcpConfig: (overridePath?: string): Promise<string | undefined> =>
      readConfig(files, options, overridePath),
    ruleRealPath: (name: AgyRuleName): Promise<string | undefined> => files.path(ruleRelativeOf(name)),
    async readRule(name: AgyRuleName): Promise<RuleFile | undefined> {
      const path = await files.path(ruleRelativeOf(name));
      const text = await textOf(path);
      if (path !== undefined && text !== undefined) {
        return { path, text };
      }
    },
    resolveOutside: (path: string): Promise<string | undefined> => resolveOutside(live, options, path),
  };
}

function agySummariesPath(home: string | undefined, resolvePath: ResolvePath): Promise<string | undefined> {
  return filesOf(home, resolvePath).path(SUMMARIES_DB);
}

export type { AgyState, CatalogToolFile, TranscriptWatch };
export { agySummariesPath, createAgyState };
