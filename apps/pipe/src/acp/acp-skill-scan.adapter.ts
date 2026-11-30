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
  log(line: string): void;
  realPathOf(path: string): Promise<string | undefined>;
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

/** The real file a path leads to, links followed; `undefined` when the path is not a file at the end. */
async function realFileOf(path: string, scan: SkillScanState): Promise<string | undefined> {
  const real = await scan.realPathOf(path);
  if (real === undefined) {
    return undefined;
  }
  const stat = await Bun.file(real)
    .stat()
    .catch(ignoreExpectedFsError(scan.log, `seatd-pipe: could not stat skill file ${real}`));
  if (stat?.isFile() === true) {
    return real;
  }
  return undefined;
}

/** Whether a folder carries a `.git` entry, the marker that ends the workspace walk. */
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
      if (dir === undefined) {
        return;
      }
      return { root, dir };
    }),
  );
  const ownDirs = new Set<string>();
  for (const entry of resolved) {
    if (entry !== undefined && entry.root.project === undefined) {
      ownDirs.add(entry.dir);
    }
  }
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

/** The skill or command at one real file, from one bounded read that yields both its metadata and its body. */
async function readSkillItem(place: {
  readonly file: string;
  readonly folder: string | undefined;
  readonly root: string;
  readonly indexPath: string | undefined;
  readonly unaccountedFile: string | undefined;
  readonly fallbackName: string;
  readonly scan: SkillScanState;
}): Promise<LocalSkillItem | undefined> {
  if (place.scan.retainedBodyBytes >= MAX_TOTAL_SKILL_BODY_BYTES) {
    return undefined;
  }
  const source = Bun.file(place.file);
  const stat = await source
    .stat()
    .catch(ignoreExpectedFsError(place.scan.log, `seatd-pipe: could not stat skill ${place.file}`));
  if (stat?.isFile() !== true) {
    return undefined;
  }
  const remaining = Math.min(SKILL_BODY_MAX_BYTES, MAX_TOTAL_SKILL_BODY_BYTES - place.scan.retainedBodyBytes);
  if (remaining <= 0) {
    return undefined;
  }
  const bytes: Uint8Array | undefined = await source
    .slice(0, remaining)
    .bytes()
    .catch(ignoreExpectedFsError(place.scan.log, `seatd-pipe: could not read skill ${place.file}`));
  if (bytes === undefined) {
    return undefined;
  }
  place.scan.retainedBodyBytes += bytes.byteLength;
  const document = skillDocumentOf(skillTextOfBytes(bytes), stat.size > remaining);
  let body: string | undefined;
  if (place.unaccountedFile === undefined) {
    body = skillBodyOf(document, place.file);
  }
  return skillItemOf({
    metadata: document,
    body,
    file: place.file,
    folder: place.folder,
    root: place.root,
    indexPath: place.indexPath,
    unaccountedFile: place.unaccountedFile,
    fallbackName: place.fallbackName,
  });
}

async function skillAt(
  place: { readonly dir: string; readonly name: string },
  under: { readonly root: SkillRoot; readonly scan: SkillScanState },
): Promise<LocalSkillItem | undefined> {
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
  const file = await realFileOf(`${folder}/${SKILL_FILE}`, scan);
  if (file === undefined) {
    return undefined;
  }
  const trust = skillTrustOf({ root, entryName: name, folder, file });
  const skill = await readSkillItem({
    file,
    folder,
    root: root.path,
    indexPath: trust.indexPath,
    unaccountedFile: trust.unaccountedFile,
    fallbackName: valid,
    scan,
  });
  if (skill === undefined || root.disabled.has(skill.name)) {
    return undefined;
  }
  return skill;
}

async function commandAt(
  place: { readonly dir: string; readonly name: string },
  under: { readonly root: SkillDir; readonly scan: SkillScanState },
): Promise<LocalSkillItem | undefined> {
  const { dir, name } = place;
  const { root, scan } = under;
  if (!name.endsWith(COMMAND_SUFFIX)) {
    return undefined;
  }
  const valid = validSkillNameOf(name.slice(0, -COMMAND_SUFFIX.length));
  if (valid === undefined) {
    return undefined;
  }
  const file = await realFileOf(`${dir}/${name}`, scan);
  if (file === undefined) {
    return undefined;
  }
  return readSkillItem({
    file,
    folder: undefined,
    root: root.path,
    indexPath: undefined,
    unaccountedFile: commandUnaccountedFileOf({ root, file }),
    fallbackName: valid,
    scan,
  });
}

/** Every skill folder under the roots, root by root in order. */
async function scanSkills(
  roots: readonly SkillRoot[],
  scan: SkillScanState,
): Promise<readonly LocalSkillItem[]> {
  const resolved = await resolveRoots(roots, scan);
  const perRoot = await Promise.all(
    resolved.map(async ({ root, dir }) => {
      const names = await childNamesOf(dir, scan);
      if (names === undefined) {
        return [];
      }
      const found = await Promise.all(names.map((name) => skillAt({ dir, name }, { root, scan })));
      return found.filter((skill) => skill !== undefined);
    }),
  );
  return perRoot.flat();
}

/** Every command file under the roots, root by root in order. */
async function scanCommands(
  roots: readonly SkillDir[],
  scan: SkillScanState,
): Promise<readonly LocalSkillItem[]> {
  const resolved = await resolveRoots(
    roots.map((root) => ({ ...root, disabled: NO_DISABLED })),
    scan,
  );
  const perRoot = await Promise.all(
    resolved.map(async ({ root, dir }) => {
      const names = await childNamesOf(dir, scan);
      if (names === undefined) {
        return [];
      }
      const found = await Promise.all(names.map((name) => commandAt({ dir, name }, { root, scan })));
      return found.filter((command) => command !== undefined);
    }),
  );
  return perRoot.flat();
}

export type { SkillRoot, SkillScanState };
export { hasGitMarker, NO_DISABLED, realDirectoryOf, realFileOf, scanCommands, scanSkills };
