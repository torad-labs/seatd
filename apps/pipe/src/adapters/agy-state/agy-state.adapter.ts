import {
  dirMtimeOf,
  entriesOf,
  isRemoved,
  sliceOf,
  statOf,
  type TranscriptRange,
  type TranscriptSlice,
  type TranscriptStat,
  textOf,
} from "./agy-file.adapter.ts";
import {
  type AgyRuleName,
  agyRootOf,
  BRAIN_DIR,
  CATALOG_DIR,
  FULL_TRANSCRIPT_NAME,
  isSessionId,
  isWithinRoot,
  logsDirOf,
  MCP_CONFIG,
  messagesDirOf,
  pathUnderRoot,
  ruleRelativeOf,
  STORE_SILENT_NOTE,
  SUMMARIES_DB,
  serverDirOf,
  TRANSCRIPT_NAME,
  taskLogOf,
} from "./agy-paths.policy.ts";
import type {
  AgyState,
  CatalogFiles,
  CatalogToolFile,
  Files,
  ResolvePath,
  RuleFile,
  StateOptions,
  TranscriptSource,
  TranscriptWatch,
  WatchTranscriptOptions,
} from "./agy-state.types.ts";

const READ_LIST = "read.json";

function createHomeRootLookup(
  home: string | undefined,
  resolvePath: ResolvePath,
): () => Promise<string | undefined> {
  let homeRootTask: Promise<string | undefined> | undefined;
  return function homeRoot(): Promise<string | undefined> {
    if (home === undefined || home.length === 0) {
      return Promise.resolve(undefined);
    }
    homeRootTask ??= Promise.resolve()
      .then(() => resolvePath(home))
      .then(
        (resolved) => {
          if (resolved !== undefined) {
            const root = agyRootOf(resolved);
            if (root !== undefined) {
              return root;
            }
          }
          homeRootTask = undefined;
        },
        (error: unknown) => {
          homeRootTask = undefined;
          throw error;
        },
      );
    return homeRootTask;
  };
}

function filesOf(home: string | undefined, resolvePath: ResolvePath): Files {
  let logicalRoot: string | undefined;
  if (home !== undefined && home.length > 0) {
    logicalRoot = agyRootOf(home);
  }
  const homeRoot = createHomeRootLookup(home, resolvePath);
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
  // An override inside the tree is allowed only for the designated config.
  const permitted = await files.path(MCP_CONFIG);
  if (permitted !== undefined && (await options.resolvePath(overridePath)) === permitted) {
    return textOf(permitted);
  }
  return undefined;
}

async function watchTranscript(
  id: string,
  deps: {
    readonly fileName: string;
    readonly callbacks: WatchTranscriptOptions;
    readonly files: Files;
    readonly options: StateOptions;
  },
): Promise<TranscriptWatch | undefined> {
  const { fileName, callbacks, files, options } = deps;
  const dirPath = await files.path(logsDirOf(id));
  if (dirPath === undefined) {
    return undefined;
  }
  const expected = `${dirPath}/${fileName}`;
  const resolved = await options.resolvePath(expected);
  if (resolved !== undefined && resolved !== expected) {
    return undefined;
  }
  return options.watchFile({ ...callbacks, dirPath, fileName });
}

/** One of the two transcripts `agy` keeps of a conversation. */
function transcriptOf(fileName: string, files: Files, options: StateOptions): TranscriptSource {
  const pathOf = (id: string): Promise<string | undefined> => files.path(transcriptRelative(id, fileName));
  return {
    readTranscript: async (id: string, range: TranscriptRange): Promise<TranscriptSlice | undefined> =>
      sliceOf(await pathOf(id), range),
    async statTranscript(id: string): Promise<TranscriptStat | undefined> {
      const path = await pathOf(id);
      if (path !== undefined) {
        return options.statFile(path);
      }
    },
    watchTranscript: (id: string, callbacks: WatchTranscriptOptions): Promise<TranscriptWatch | undefined> =>
      watchTranscript(id, { fileName, callbacks, files, options }),
  };
}

/** The names in `agy`'s list of read messages; none that can be told while it is being written. */
function readIdsOf(text: string): ReadonlySet<string> | undefined {
  try {
    return new Set(Object.keys(JSON.parse(text)));
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
}

async function unreadMessagesOf(files: Files, id: string): Promise<readonly string[]> {
  const relative = messagesDirOf(id);
  const names = await entriesOf(await files.path(relative), "*.json");
  const ids = readIdsOf((await textOf(await files.path(`${relative}/${READ_LIST}`))) ?? "{}");
  if (ids === undefined) {
    return [];
  }
  const unread = names.filter((name) => name !== READ_LIST && !ids.has(name.slice(0, -".json".length)));
  const texts = await Promise.all(
    unread.map(async (name) => await textOf(await files.path(`${relative}/${name}`))),
  );
  return texts.filter((text) => text !== undefined);
}

function createAgyState(options: StateOptions): AgyState {
  const files = filesOf(options.home, options.resolvePath);
  return {
    ...transcriptOf(TRANSCRIPT_NAME, files, options),
    whole: transcriptOf(FULL_TRANSCRIPT_NAME, files, options),
    async readFullTranscriptTail(id: string, length: number): Promise<TranscriptSlice | undefined> {
      return sliceOf(await files.path(transcriptRelative(id, FULL_TRANSCRIPT_NAME)), { tail: length });
    },
    readTaskLogTail: async (task: string, length: number): Promise<TranscriptSlice | undefined> =>
      sliceOf(await files.path(taskLogOf(task)), { tail: length }),
    readUnreadMessages: (id: string): Promise<readonly string[]> => unreadMessagesOf(files, id),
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
    resolveOutside: (path: string): Promise<string | undefined> => resolveOutside(files, options, path),
    retryPasswordStore: async (): Promise<boolean> => isRemoved(await files.path(STORE_SILENT_NOTE)),
  };
}

function agySummariesPath(home: string | undefined, resolvePath: ResolvePath): Promise<string | undefined> {
  return filesOf(home, resolvePath).path(SUMMARIES_DB);
}

export type { AgyState, CatalogToolFile, TranscriptSource, TranscriptWatch } from "./agy-state.types.ts";
export { agySummariesPath, createAgyState };
