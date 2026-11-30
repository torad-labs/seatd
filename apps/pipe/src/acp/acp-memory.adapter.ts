import type { AgyState } from "../adapters/agy-state/agy-state.adapter.ts";
import { realPathOf } from "../adapters/host-files/real-path.adapter.ts";
import { createTranslatorAgyState } from "./acp-agy-state.adapter.ts";
import type { MemoryFileText, MemoryFileType } from "./acp-context.types.ts";
import { ignoreExpectedFsError } from "./acp-error.policy.ts";
import {
  createMemorySection,
  importPathOf,
  isInsideFolder,
  isTextFileName,
  type MemorySection,
  memoryImportsOf,
  rulePathsInByteOrder,
} from "./acp-memory.policy.ts";
import { isRuleImport, ruleBodyOf } from "./acp-memory-rules.policy.ts";

const MAX_IMPORT_DEPTH = 5;
const MAX_FILE_BYTES = 262_144;
const NUL = "\u0000";
const ENTRIES = new Bun.Glob("*");
const MARKDOWN_SUFFIX = ".md";
const logStderr = (line: string): boolean => process.stderr.write(`seatd-pipe: ${line}\n`);
const onFsError = (op: string): ((error: unknown) => undefined) => ignoreExpectedFsError(logStderr, op);

interface MemorySource {
  readonly path: string;
  readonly type: MemoryFileType;
  readonly kind?: "rule" | "rules-folder";
  readonly ownerDir?: string | undefined;
}

interface MemoryOptions {
  readonly cwd: string;
  readonly configDir: string | undefined;
  readonly agy?: AgyState;
  readonly home: string | undefined;
}

interface Confinement {
  readonly cwd: string;
  readonly realCwd: string;
  readonly agy: AgyState;
}

interface MemoryRead {
  readonly home: string | undefined;
  readonly confinement: Confinement;
  readonly ruleRealPaths: ReadonlySet<string>;
  readonly loadedByAgy: ReadonlySet<string | undefined>;
  readonly seen: Set<string>;
  readonly section: MemorySection;
}

async function factsOf(
  path: string,
): Promise<{ readonly identity: string; readonly bytes: number } | undefined> {
  const stats = await Bun.file(path)
    .stat()
    .catch(onFsError(`stat ${path}`));
  if (stats?.isFile()) {
    return { identity: `${stats.dev}:${stats.ino}`, bytes: stats.size };
  }
  return undefined;
}

async function confinedPathOf(source: MemorySource, confinement: Confinement): Promise<string | undefined> {
  if (source.type === "User") {
    return confinement.agy.resolveOutside(source.path);
  }
  if (!isInsideFolder(source.path, confinement.cwd)) {
    return undefined;
  }
  const real = await confinement.agy.resolveOutside(source.path);
  if (real !== undefined && isInsideFolder(real, confinement.realCwd)) {
    return real;
  }
  return undefined;
}

function projectFoldersOf(cwd: string): readonly string[] {
  const upward: string[] = [];
  for (let dir = cwd; dir !== "/"; ) {
    upward.push(dir);
    const slash = dir.lastIndexOf("/");
    if (slash < 0) {
      break;
    }
    dir = dir.slice(0, slash) || "/";
  }
  return upward.reverse();
}

function sourcesOf(options: MemoryOptions): readonly MemorySource[] {
  const sources: MemorySource[] = [];
  if (options.configDir?.startsWith("/") === true) {
    sources.push(
      { path: `${options.configDir}/CLAUDE.md`, type: "User" },
      { path: `${options.configDir}/rules`, type: "User", kind: "rules-folder" },
    );
  }
  for (const dir of projectFoldersOf(options.cwd)) {
    sources.push(
      { path: `${dir}/CLAUDE.md`, type: "Project", ownerDir: dir },
      { path: `${dir}/.claude/CLAUDE.md`, type: "Project", ownerDir: dir },
      { path: `${dir}/.claude/rules`, type: "Project", kind: "rules-folder", ownerDir: dir },
      { path: `${dir}/CLAUDE.local.md`, type: "Local", ownerDir: dir },
    );
  }
  return sources;
}

async function visitInTurn<Visited>(
  visited: readonly Visited[],
  read: (one: Visited) => Promise<void>,
): Promise<void> {
  await visited.reduce(async (before, one) => {
    await before;
    await read(one);
  }, Promise.resolve());
}

async function directoryEntriesOf(dir: string, addRule: (name: string) => void): Promise<readonly string[]> {
  const names: string[] = [];
  try {
    const options = { cwd: dir, dot: true, followSymlinks: false };
    const regularFiles = new Set<string>();
    for await (const file of ENTRIES.scan({ ...options, onlyFiles: true })) {
      regularFiles.add(file);
      if (file.endsWith(MARKDOWN_SUFFIX)) {
        addRule(file);
      }
    }
    for await (const name of ENTRIES.scan({ ...options, onlyFiles: false })) {
      if (!regularFiles.has(name)) {
        names.push(`${name}/`);
      }
    }
  } catch (error: unknown) {
    onFsError(`scan ${dir}`)(error);
    return [];
  }
  return rulePathsInByteOrder(names).map((name) => name.slice(0, -1));
}

async function rulesIn(root: MemorySource, confinement: Confinement): Promise<ReadonlyMap<string, string>> {
  const rules = new Map<string, string>();
  const seenDirs = new Set<string>();
  const descend = async (folder: string, realFolder: string): Promise<void> => {
    if (seenDirs.has(realFolder)) {
      return;
    }
    seenDirs.add(realFolder);
    const entries = await directoryEntriesOf(realFolder, (name) => {
      rules.set(`${folder}/${name}`, `${realFolder}/${name}`);
    });
    await visitInTurn(entries, async (name) => {
      const path = `${folder}/${name}`;
      const real = await confinedPathOf({ path, type: root.type }, confinement);
      if (real === undefined) {
        return;
      }
      const stats = await Bun.file(real)
        .stat()
        .catch(onFsError(`stat ${real}`));
      if (stats?.isDirectory()) {
        await descend(path, real);
      } else if (stats?.isFile() && name.endsWith(MARKDOWN_SUFFIX)) {
        rules.set(path, real);
      }
    });
  };
  const realRoot = await confinedPathOf(root, confinement);
  if (realRoot !== undefined) {
    await descend(root.path, realRoot);
  }
  return rules;
}

async function discoverSources(
  options: MemoryOptions,
  confinement: Confinement,
): Promise<{ readonly ordered: readonly MemorySource[]; readonly ruleRealPaths: ReadonlySet<string> }> {
  const ordered: MemorySource[] = [];
  const ruleRealPaths = new Set<string>();
  await visitInTurn(sourcesOf(options), async (source) => {
    if (source.kind !== "rules-folder") {
      ordered.push(source);
      return;
    }
    const rules = await rulesIn(source, confinement);
    for (const path of rulePathsInByteOrder([...rules.keys()])) {
      ordered.push({ path, type: source.type, kind: "rule" });
    }
    for (const real of rules.values()) {
      ruleRealPaths.add(real);
    }
  });
  return { ordered, ruleRealPaths };
}

async function realMemoryPathOf(
  source: MemorySource,
  depth: number,
  memory: MemoryRead,
): Promise<string | undefined> {
  if (depth > 0 || source.kind === "rule") {
    const real = await confinedPathOf(source, memory.confinement);
    if (real !== undefined && (source.type === "User" || isTextFileName(real))) {
      return real;
    }
    return undefined;
  }
  const real = await memory.confinement.agy.resolveOutside(source.path);
  if (real === undefined || source.type === "User") {
    return real;
  }
  const owner = source.ownerDir ?? memory.confinement.cwd;
  if (isInsideFolder(real, (await realPathOf(owner)) ?? owner) && isTextFileName(real)) {
    return real;
  }
  return undefined;
}

async function readMemoryFile(
  source: MemorySource,
  depth: number,
  memory: MemoryRead,
): Promise<string | undefined> {
  if (memory.section.hasReachedLimit || !isTextFileName(source.path)) {
    return undefined;
  }
  const real = await realMemoryPathOf(source, depth, memory);
  if (real === undefined) {
    return undefined;
  }
  const facts = await factsOf(real);
  if (facts === undefined || memory.seen.has(facts.identity) || facts.bytes > MAX_FILE_BYTES) {
    return undefined;
  }
  memory.seen.add(facts.identity);
  const slice = Bun.file(real).slice(0, MAX_FILE_BYTES);
  let text = await slice.text().catch(onFsError(`could not read ${real}`));
  if (text === undefined || text.includes(NUL)) {
    return undefined;
  }
  if (source.kind === "rule" || (depth > 0 && isRuleImport(source.path, real, memory.ruleRealPaths))) {
    text = ruleBodyOf(text);
  }
  if (text === undefined || text.trim().length === 0) {
    return undefined;
  }
  if (
    memory.loadedByAgy.has(facts.identity) ||
    memory.section.append({ path: source.path, type: source.type, text })
  ) {
    return text;
  }
  return undefined;
}

async function visit(source: MemorySource, depth: number, memory: MemoryRead): Promise<void> {
  const text = await readMemoryFile(source, depth, memory);
  if (text === undefined || depth >= MAX_IMPORT_DEPTH) {
    return;
  }
  const imports = memoryImportsOf(text)
    .map((reference) => importPathOf(reference, { importer: source.path, home: memory.home }))
    .filter((path): path is string => path !== undefined);
  await visitInTurn(imports, (path) => visit({ path, type: source.type }, depth + 1, memory));
}

async function readClaudeMemory(options: MemoryOptions): Promise<readonly MemoryFileText[]> {
  const agy = options.agy ?? createTranslatorAgyState(options.home, "off");
  const [a, b, c, d, realCwd] = await Promise.all([
    agy.resolveOutside(`${options.cwd}/AGENTS.md`),
    agy.resolveOutside(`${options.cwd}/GEMINI.md`),
    agy.ruleRealPath("GEMINI.md"),
    agy.ruleRealPath("AGENTS.md"),
    realPathOf(options.cwd),
  ]);
  const resolvedCwd = realCwd ?? options.cwd;
  const agyLoads = [
    ...[a, b].filter((path): path is string => path !== undefined && isInsideFolder(path, resolvedCwd)),
    ...[c, d].filter((path): path is string => path !== undefined),
  ];
  const confinement = { cwd: options.cwd, realCwd: resolvedCwd, agy };
  const { ordered, ruleRealPaths } = await discoverSources(options, confinement);
  const memory: MemoryRead = {
    home: options.home,
    confinement,
    ruleRealPaths,
    loadedByAgy: new Set(await Promise.all(agyLoads.map(async (path) => (await factsOf(path))?.identity))),
    seen: new Set(),
    section: createMemorySection(),
  };
  await visitInTurn(ordered, (source) => visit(source, 0, memory));
  return memory.section.files;
}

export { readClaudeMemory };
