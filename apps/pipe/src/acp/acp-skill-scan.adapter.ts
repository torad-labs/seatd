import { describeError, ignoreExpectedFsError } from "./acp-error.policy.ts";
import {
  SKILL_BODY_MAX_BYTES,
  skillBodyOf,
  skillDocumentOf,
  skillTextOfBytes,
} from "./acp-skill-markdown.policy.ts";
import {
  commandUnaccountedFileOf,
  fileNameOf,
  SKILL_FILE,
  type SkillDir,
  skillTrustOf,
} from "./acp-skill-roots.policy.ts";
import { skillItemOf, validSkillNameOf } from "./acp-skills.policy.ts";
import type { LocalSkillItem } from "./acp-skills.types.ts";

/*
 * Reads skill and command folders in sorted order (capped at 1,000 per root and 16 MiB total body bytes),
 * resolving real paths through the catalog's resolver so `--agy-reads=off` refuses links into `agy`'s tree.
 */

const COMMAND_SUFFIX = ".md";
const GIT_MARKER = ".git";
// A crowded directory must not monopolize the Desktop initialization handshake.
const MAX_ENTRIES_PER_ROOT = 1000;
// Bound total retained skill and command bodies across all scanned roots so a repo cannot OOM the translator.
const MAX_TOTAL_SKILL_BODY_BYTES = 16_777_216;
const NO_DISABLED: ReadonlySet<string> = new Set();

/** One folder to scan: the path it is declared as, whose it is, and the skill names turned off inside it. */
interface SkillRoot extends SkillDir {
  readonly disabled: ReadonlySet<string>;
}

interface ResolvedRoot {
  readonly root: SkillRoot;
  readonly dir: string;
}

/**
 * What one catalog's scans share across rescans: the log, which crowded folders already reported their cap, and how
 * a path resolves (its real path, or none when it may not be read).
 */
interface SkillScanState {
  readonly reportedLargeRoots: Set<string>;
  retainedBodyBytes: number;
  hasReportedBodyCap: boolean;
  readonly maxTotalBodyBytes?: number | undefined;
  log(line: string): void;
  realPathOf(path: string): Promise<string | undefined>;
}

interface ResolvedSkillFile {
  readonly file: string;
  readonly fileSize: number;
  readonly folder: string | undefined;
  readonly root: string;
  readonly indexPath: string | undefined;
  readonly unaccountedFile: string | undefined;
  readonly fallbackName: string;
  readonly disabled: ReadonlySet<string>;
}

/** The real folder a path leads to, links followed; `undefined` when the path is not a folder at the end. */
async function realDirectoryOf(path: string, scan: SkillScanState): Promise<string | undefined> {
  const real = await scan.realPathOf(path);
  if (real === undefined) {
    return undefined;
  }
  const stat = await Bun.file(real)
    .stat()
    .catch(ignoreExpectedFsError(scan.log, `seatd-pipe: could not stat skill directory ${real}`));
  if (stat?.isDirectory() === true) {
    return real;
  }
  return undefined;
}

/** The real file and byte size a path leads to, links followed; `undefined` when not a file. */
async function realFileWithSize(
  path: string,
  scan: SkillScanState,
): Promise<{ readonly file: string; readonly fileSize: number } | undefined> {
  const real = await scan.realPathOf(path);
  if (real === undefined) {
    return undefined;
  }
  const stat = await Bun.file(real)
    .stat()
    .catch(ignoreExpectedFsError(scan.log, `seatd-pipe: could not stat skill file ${real}`));
  if (stat?.isFile() === true) {
    return { file: real, fileSize: stat.size };
  }
  return undefined;
}

/** The real file a path leads to, links followed; `undefined` when the path is not a file at the end. */
async function realFileOf(path: string, scan: SkillScanState): Promise<string | undefined> {
  return (await realFileWithSize(path, scan))?.file;
}

async function hasGitMarker(dir: string): Promise<boolean> {
  const marker = `${dir}/${GIT_MARKER}`;
  const stat = await Bun.file(marker)
    .stat()
    .catch(
      ignoreExpectedFsError(
        (line: string) => process.stderr.write(`${line}\n`),
        `seatd-pipe: could not stat ${marker}`,
      ),
    );
  return stat?.isDirectory() === true || stat?.isFile() === true;
}

/** A folder's entry names, capped and sorted; `undefined` when the folder cannot be listed at all. */
async function childNamesOf(dir: string, scan: SkillScanState): Promise<readonly string[] | undefined> {
  const names: string[] = [];
  try {
    for await (const name of new Bun.Glob("*").scan({ cwd: dir, onlyFiles: false, dot: true })) {
      names.push(name);
      if (names.length > MAX_ENTRIES_PER_ROOT) {
        if (!scan.reportedLargeRoots.has(dir)) {
          scan.reportedLargeRoots.add(dir);
          scan.log(`seatd-pipe: skill discovery capped at ${MAX_ENTRIES_PER_ROOT} entries for ${dir}`);
        }
        break;
      }
    }
  } catch (error: unknown) {
    scan.log(`seatd-pipe: could not list ${fileNameOf(dir)}: ${describeError(error)}`);
    return undefined;
  }
  return names.slice(0, MAX_ENTRIES_PER_ROOT).sort();
}

async function resolveRoots(
  roots: readonly SkillRoot[],
  scan: SkillScanState,
): Promise<readonly ResolvedRoot[]> {
  const resolved = await Promise.all(
    roots.map(async (root) => {
      const dir = await realDirectoryOf(root.path, scan);
      if (dir !== undefined) {
        return { root, dir };
      }
    }),
  );
  const ownDirs = new Set(
    resolved
      .filter((entry): entry is ResolvedRoot => entry !== undefined && entry.root.project === undefined)
      .map((entry) => entry.dir),
  );
  const seen = new Set<string>();
  return resolved.filter((entry): entry is ResolvedRoot => {
    if (entry === undefined || seen.has(entry.dir)) {
      return false;
    }
    // A project folder that links to one of the person's own folders must never claim it under the project's boundary.
    if (entry.root.project !== undefined && ownDirs.has(entry.dir)) {
      return false;
    }
    seen.add(entry.dir);
    return true;
  });
}

function budgetCandidates(
  candidates: readonly ResolvedSkillFile[],
  scan: SkillScanState,
): readonly (ResolvedSkillFile & { readonly readLimit: number })[] {
  const cap = scan.maxTotalBodyBytes ?? MAX_TOTAL_SKILL_BODY_BYTES;
  const reportCap = (): void => {
    if (!scan.hasReportedBodyCap) {
      scan.hasReportedBodyCap = true;
      scan.log(
        `seatd-pipe: skill discovery reached the ${cap}-byte total body cap; truncating remaining skills`,
      );
    }
  };
  const budgeted: (ResolvedSkillFile & { readonly readLimit: number })[] = [];
  for (const candidate of candidates) {
    const remaining = cap - scan.retainedBodyBytes;
    if (remaining <= 0) {
      reportCap();
      break;
    }
    const readLimit = Math.min(SKILL_BODY_MAX_BYTES, remaining);
    if (candidate.fileSize > readLimit && remaining < SKILL_BODY_MAX_BYTES) {
      reportCap();
    }
    scan.retainedBodyBytes += Math.min(candidate.fileSize, readLimit);
    budgeted.push({ ...candidate, readLimit });
  }
  return budgeted;
}

async function readBudgetedSkill(
  candidate: ResolvedSkillFile & { readonly readLimit: number },
  scan: SkillScanState,
): Promise<LocalSkillItem | undefined> {
  const bytes = await Bun.file(candidate.file)
    .slice(0, candidate.readLimit)
    .bytes()
    .catch(ignoreExpectedFsError(scan.log, `seatd-pipe: could not read skill ${candidate.file}`));
  if (bytes === undefined) {
    return undefined;
  }
  const document = skillDocumentOf(skillTextOfBytes(bytes), candidate.fileSize > candidate.readLimit);
  let body: string | undefined;
  if (candidate.unaccountedFile === undefined) {
    body = skillBodyOf(document, candidate.file);
  }
  const skill = skillItemOf({ ...candidate, metadata: document, body });
  if (candidate.disabled.has(skill.name)) {
    return undefined;
  }
  return skill;
}

async function resolveSkillEntry(
  place: { readonly dir: string; readonly name: string },
  under: { readonly root: SkillRoot; readonly scan: SkillScanState },
): Promise<ResolvedSkillFile | undefined> {
  const { dir, name } = place;
  const { root, scan } = under;
  const valid = validSkillNameOf(name);
  if (valid === undefined || root.disabled.has(valid)) {
    return undefined;
  }
  const folder = await realDirectoryOf(`${dir}/${name}`, scan);
  if (folder === undefined) {
    return undefined;
  }
  const found = await realFileWithSize(`${folder}/${SKILL_FILE}`, scan);
  if (found === undefined) {
    return undefined;
  }
  const trust = skillTrustOf({ root, entryName: name, folder, file: found.file });
  return { ...found, ...trust, folder, root: root.path, fallbackName: valid, disabled: root.disabled };
}

async function resolveCommandEntry(
  place: { readonly dir: string; readonly name: string },
  under: { readonly root: SkillRoot; readonly scan: SkillScanState },
): Promise<ResolvedSkillFile | undefined> {
  const { dir, name } = place;
  const { root, scan } = under;
  if (!name.endsWith(COMMAND_SUFFIX)) {
    return undefined;
  }
  const valid = validSkillNameOf(name.slice(0, -COMMAND_SUFFIX.length));
  if (valid === undefined) {
    return undefined;
  }
  const found = await realFileWithSize(`${dir}/${name}`, scan);
  if (found === undefined) {
    return undefined;
  }
  return {
    ...found,
    folder: undefined,
    root: root.path,
    indexPath: undefined,
    unaccountedFile: commandUnaccountedFileOf({ root, file: found.file }),
    fallbackName: valid,
    disabled: NO_DISABLED,
  };
}

async function scanRootEntries(
  roots: readonly SkillRoot[],
  scan: SkillScanState,
  resolveEntry: typeof resolveSkillEntry,
): Promise<readonly LocalSkillItem[]> {
  const resolved = await resolveRoots(roots, scan);
  const perRoot = await Promise.all(
    resolved.map(async ({ root, dir }) => {
      const names = await childNamesOf(dir, scan);
      if (names === undefined) {
        return [];
      }
      const found = await Promise.all(names.map((name) => resolveEntry({ dir, name }, { root, scan })));
      return found.filter((entry) => entry !== undefined);
    }),
  );
  const budgeted = budgetCandidates(perRoot.flat(), scan);
  const loaded = await Promise.all(budgeted.map((entry) => readBudgetedSkill(entry, scan)));
  return loaded.filter((skill) => skill !== undefined);
}

/** Every skill folder under the roots, root by root in order. */
function scanSkills(roots: readonly SkillRoot[], scan: SkillScanState): Promise<readonly LocalSkillItem[]> {
  return scanRootEntries(roots, scan, resolveSkillEntry);
}

/** Every command file under the roots, root by root in order. */
function scanCommands(roots: readonly SkillDir[], scan: SkillScanState): Promise<readonly LocalSkillItem[]> {
  const commandRoots = roots.map((root) => ({ ...root, disabled: NO_DISABLED }));
  return scanRootEntries(commandRoots, scan, resolveCommandEntry);
}

export type { SkillRoot, SkillScanState };
export { hasGitMarker, NO_DISABLED, realDirectoryOf, realFileOf, scanCommands, scanSkills };
