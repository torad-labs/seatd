import { realPathOf } from "../adapters/host-files/real-path.adapter.ts";
import { isExpectedFsError } from "./acp-error.policy.ts";
import { jsonObjectOf } from "./acp-hook-settings.policy.ts";
import { isJsonRecord, recordField } from "./acp-json.policy.ts";
import { ancestorDirsOf } from "./acp-skill-roots.policy.ts";

const GIT_MARKER = ".git";
const MAX_TRUST_FILE_BYTES = 8_388_608;
const TRAILING_SLASHES = /\/+$/u;

interface WorkspaceTrustInput {
  readonly cwd: string;
  readonly realCwd: string;
  readonly configDir: string | undefined;
  readonly homeDir: string | undefined;
  readonly isProjectTrusted: boolean | undefined;
  readonly resolve?: ((path: string) => Promise<string | undefined>) | undefined;
}

function normalizedDirOf(dir: string): string {
  const trimmed = dir.replace(TRAILING_SLASHES, "");
  if (trimmed.length > 0) {
    return trimmed;
  }
  return "/";
}

async function readBoundedFile(path: string, maxBytes: number): Promise<string | undefined> {
  try {
    const file = Bun.file(path);
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maxBytes) {
      return undefined;
    }
    return await file.slice(0, maxBytes).text();
  } catch (error: unknown) {
    if (isExpectedFsError(error)) {
      return undefined;
    }
    throw error;
  }
}

async function hasGitMarker(dir: string): Promise<boolean> {
  const stat = await Bun.file(`${dir}/${GIT_MARKER}`)
    .stat()
    .catch((error: unknown) => {
      if (isExpectedFsError(error)) {
        return;
      }
      throw error;
    });
  return stat?.isDirectory() === true || stat?.isFile() === true;
}

/**
 * Trust candidates: when inside a git repository, `dir` and ancestors up to `.git` (stopping before `homeDir`
 * unless `dir === homeDir`). Non-git folders (such as extracted archives in `~/Downloads`) check `dir` alone.
 */
async function trustScopeDirsOf(dir: string, homeDir: string | undefined): Promise<readonly string[]> {
  const normalized = normalizedDirOf(dir);
  let normalizedHome: string | undefined;
  if (homeDir?.startsWith("/") === true) {
    normalizedHome = normalizedDirOf(homeDir);
  }
  const bounded: string[] = [];
  for (const candidate of ancestorDirsOf(normalized)) {
    const isHome = normalizedHome !== undefined && candidate === normalizedHome;
    if (isHome && bounded.length > 0) {
      break;
    }
    bounded.push(candidate);
    if (isHome) {
      break;
    }
  }
  const markers = await Promise.all(bounded.map(hasGitMarker));
  const gitIndex = markers.indexOf(true);
  if (gitIndex !== -1) {
    return bounded.slice(0, gitIndex + 1);
  }
  return [normalized];
}

function trustFilesOf(input: WorkspaceTrustInput): readonly string[] {
  const files: string[] = [];
  if (input.configDir?.startsWith("/") === true) {
    files.push(`${normalizedDirOf(input.configDir)}/.claude.json`);
  }
  if (input.homeDir?.startsWith("/") === true) {
    files.push(`${normalizedDirOf(input.homeDir)}/.claude.json`);
  }
  return [...new Set(files)];
}

function exactTrustInRecord(
  projects: ReturnType<typeof recordField>,
  dirs: readonly string[],
): boolean | undefined {
  if (projects === undefined) {
    return undefined;
  }
  for (const dir of dirs) {
    if (Object.hasOwn(projects, dir)) {
      const entry = projects[dir];
      if (isJsonRecord(entry) && typeof entry.hasTrustDialogAccepted === "boolean") {
        return entry.hasTrustDialogAccepted;
      }
    }
  }
  return undefined;
}

async function canonicalAliasTrustOf(
  projects: ReturnType<typeof recordField>,
  realDirs: readonly string[],
): Promise<boolean | undefined> {
  if (projects === undefined) {
    return undefined;
  }
  const entries = Object.entries(projects).flatMap(([key, entry]) => {
    if (key.startsWith("/") && isJsonRecord(entry) && typeof entry.hasTrustDialogAccepted === "boolean") {
      return [{ key, isAccepted: entry.hasTrustDialogAccepted }];
    }
    return [];
  });
  if (entries.length === 0) {
    return undefined;
  }
  const resolvedPaths = await Promise.all(entries.map((entry) => realPathOf(entry.key)));
  const byRealDir = new Map<string, boolean>();
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const resolved = resolvedPaths[index];
    if (entry !== undefined && resolved !== undefined && !byRealDir.has(normalizedDirOf(resolved))) {
      byRealDir.set(normalizedDirOf(resolved), entry.isAccepted);
    }
  }
  for (const dir of realDirs) {
    const verdict = byRealDir.get(dir);
    if (verdict !== undefined) {
      return verdict;
    }
  }
  return undefined;
}

async function readTrustVerdict(
  trustFile: string,
  input: WorkspaceTrustInput,
  realDirs: readonly string[],
): Promise<boolean | undefined> {
  let resolved: string | undefined = trustFile;
  if (input.resolve !== undefined) {
    resolved = await input.resolve(trustFile);
  }
  if (resolved === undefined) {
    return undefined;
  }
  const projects = recordField(
    jsonObjectOf(await readBoundedFile(resolved, MAX_TRUST_FILE_BYTES)),
    "projects",
  );
  const exact = exactTrustInRecord(projects, realDirs);
  if (exact !== undefined) {
    return exact;
  }
  return await canonicalAliasTrustOf(projects, realDirs);
}

/** Whether Claude Code's trust store marks `cwd` (or its canonical git repo root, excluding `$HOME`) as trusted. */
async function isWorkspaceTrusted(input: WorkspaceTrustInput): Promise<boolean> {
  if (input.isProjectTrusted !== undefined) {
    return input.isProjectTrusted;
  }
  let realHome: string | undefined;
  if (input.homeDir?.startsWith("/") === true) {
    realHome = (await realPathOf(input.homeDir)) ?? input.homeDir;
  }
  const realDirs = await trustScopeDirsOf(input.realCwd, realHome);
  const verdicts = await Promise.all(
    trustFilesOf(input).map((trustFile) => readTrustVerdict(trustFile, input, realDirs)),
  );
  return verdicts.find((verdict) => verdict !== undefined) ?? false;
}

export type { WorkspaceTrustInput };
export { isWorkspaceTrusted, readBoundedFile };
