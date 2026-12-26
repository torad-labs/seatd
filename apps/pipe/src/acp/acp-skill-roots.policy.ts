import type { SkillSource } from "./acp-skills.types.ts";

/*
 * Where Claude skills and commands live, as path text alone, matching Splice's Kotlin `SkillRoots`: the person's
 * own folders, then the workspace walk from the session's folder up to the repository root (a `.git` folder or
 * file), never into the user's home, and each place's `.claude` and `.agents` folders; and, by whose folder a skill
 * was found in, the path the startup index may name it by. Nothing here touches the disk; the adapter says which
 * folders are repository roots and canonicalizes the paths the catalog starts from.
 */

const SKILL_FILE = "SKILL.md";
const SKILLS_DIR = "skills";
const COMMANDS_DIR = "commands";
const CLAUDE_DIR = ".claude";
const AGENTS_DIR = ".agents";
const PATH_SEAM = "/";

/** The last name in a path, for a file's own name once its folders are set aside. */
function fileNameOf(path: string): string {
  return path.slice(path.lastIndexOf(PATH_SEAM) + 1);
}

function parentDirOf(dir: string): string | undefined {
  const seamAt = dir.lastIndexOf(PATH_SEAM);
  if (seamAt === -1 || dir === PATH_SEAM) {
    return undefined;
  }
  if (seamAt === 0) {
    return PATH_SEAM;
  }
  return dir.slice(0, seamAt);
}

/** `dir` and every folder above it, nearest first. */
function ancestorDirsOf(dir: string): readonly string[] {
  const dirs: string[] = [];
  let current: string | undefined = dir;
  while (current !== undefined) {
    dirs.push(current);
    current = parentDirOf(current);
  }
  return dirs;
}

/** A path made absolute against `baseDir` and free of `.` and `..`, as far as the text alone says. */
function absolutePathOf(path: string, baseDir: string): string {
  let joined = path;
  if (!path.startsWith(PATH_SEAM)) {
    joined = `${baseDir}${PATH_SEAM}${path}`;
  }
  const segments: string[] = [];
  for (const segment of joined.split(PATH_SEAM)) {
    if (segment === "..") {
      segments.pop();
    } else if (segment.length > 0 && segment !== ".") {
      segments.push(segment);
    }
  }
  return `${PATH_SEAM}${segments.join(PATH_SEAM)}`;
}

/**
 * A configured folder's value, kept as written; a blank one names nothing, and so does a relative one. The
 * person's folders are theirs because this is where they said their setup lives, and a relative value would be
 * read against the session's folder, so a project could hold the folder the index trusts as the person's.
 */
function namedDirOf(value: string | undefined): string | undefined {
  if (value === undefined || value.trim().length === 0 || !value.startsWith(PATH_SEAM)) {
    return undefined;
  }
  return value;
}

/**
 * The workspace part of the ancestor walk: from the session's folder up to and including the first repository
 * root among `gitRoots`; the user's home is never part of it, because the user sources cover home instead.
 */
function workspaceDirsOf(options: {
  readonly ancestors: readonly string[];
  readonly gitRoots: ReadonlySet<string>;
  readonly homeDir: string | undefined;
}): readonly string[] {
  const dirs: string[] = [];
  for (const dir of options.ancestors) {
    if (dir === options.homeDir) {
      break;
    }
    dirs.push(dir);
    if (options.gitRoots.has(dir)) {
      break;
    }
  }
  return dirs;
}

/** The skills folder `agy` itself searches under a workspace folder. */
function nativeSkillDirOf(dir: string): string {
  return `${dir}${PATH_SEAM}${AGENTS_DIR}${PATH_SEAM}${SKILLS_DIR}`;
}

/** One skills folder as declared, and the project it belongs to; a folder with none is the person's own. */
interface SkillDir {
  readonly path: string;
  readonly project: string | undefined;
}

/**
 * The person's own skills folders, the config folder's then `~/.agents/skills`. They come before any project's,
 * so the person's copy of a name is the one offered, run and indexed, which is Claude Code's rule; a skill a
 * toolkit links into both places then keeps its place in the index, since a project's copy can only drop out.
 */
function ownSkillDirsOf(options: {
  readonly configDir: string | undefined;
  readonly homeDir: string | undefined;
}): readonly string[] {
  const dirs: string[] = [];
  if (options.configDir !== undefined) {
    dirs.push(`${options.configDir}${PATH_SEAM}${SKILLS_DIR}`);
  }
  if (options.homeDir !== undefined) {
    dirs.push(nativeSkillDirOf(options.homeDir));
  }
  return dirs;
}

/** The repository root that ends `workspace`, or `undefined` when the walk stopped without a `.git` marker. */
function repositoryOf(workspace: readonly string[], gitRoots: ReadonlySet<string>): string | undefined {
  const last = workspace.at(-1);
  if (last !== undefined && gitRoots.has(last)) {
    return last;
  }
  return undefined;
}

/**
 * Each workspace folder's `.claude/skills` then `.agents/skills`, nearest first, with the project they belong to:
 * the repository root that ends the walk, or outside a repository the workspace folder holding them.
 */
function projectSkillDirsOf(options: {
  readonly workspace: readonly string[];
  readonly gitRoots: ReadonlySet<string>;
}): readonly SkillDir[] {
  const repository = repositoryOf(options.workspace, options.gitRoots);
  const dirs: SkillDir[] = [];
  for (const dir of options.workspace) {
    const project = repository ?? dir;
    dirs.push({ path: `${dir}${PATH_SEAM}${CLAUDE_DIR}${PATH_SEAM}${SKILLS_DIR}`, project });
    dirs.push({ path: nativeSkillDirOf(dir), project });
  }
  return dirs;
}

/** Whether a path is `dir` or lies below it, compared name by name. */
function isWithin(path: string, dir: string): boolean {
  if (dir === PATH_SEAM) {
    return path.startsWith(PATH_SEAM);
  }
  return path === dir || path.startsWith(`${dir}${PATH_SEAM}`);
}

/** What is known about where a skill's real paths came from, which decides what may be said about it. */
interface SkillTrust {
  readonly source: SkillSource;
  /** The path the startup index names the skill by; `undefined` when the index may not name it. */
  readonly indexPath: string | undefined;
  /**
   * The real path outside the project when a project's skill escapes it, so Desktop's menu names it and typing
   * it refuses to send the document or base directory; `undefined` otherwise.
   */
  readonly unaccountedFile: string | undefined;
}

/**
 * Where a skill's real paths came from, in one decision, since both answers rest on the same question.
 *
 * The index always names a skill where it was declared, `<folder>/<entry>/SKILL.md`, so every path it holds is
 * built from the folders the walk itself names and a `validSkillNameOf` name: it never names where a link lands,
 * and never carries a folder name someone else chose. `agy`'s read follows the links from there to what is
 * installed now, as Claude Code's would.
 *
 * Who may be named follows who wrote the folder the skill was found in. In one of the person's own folders every
 * skill is theirs, links included (a toolkit, stow or a dotfile manager installs skills as links). In a project's
 * folder the real folder and the real file must lie inside the project, so a project's link can point neither the
 * index nor a later read the model starts at a file or folder nobody put there.
 *
 * `unaccountedFile` is the real outside path when either the document or its folder lies outside the project: the
 * skill stays in Desktop's menu with where it points, and typing it refuses to send the document or base
 * directory to `agy`. A project's copy of a skill the person already has is never reached here at all: discovery
 * keeps the first of each name, real file and real folder, and the person's folders are read first, so their own
 * copy wins and the project's drops out.
 */
function skillTrustOf(place: {
  readonly root: SkillDir;
  readonly entryName: string;
  readonly folder: string;
  readonly file: string;
}): SkillTrust {
  const { project } = place.root;
  const declared = `${place.root.path}${PATH_SEAM}${place.entryName}${PATH_SEAM}${SKILL_FILE}`;
  if (project === undefined) {
    return { source: "user", indexPath: declared, unaccountedFile: undefined };
  }
  if (!isWithin(place.file, project)) {
    return { source: "project", indexPath: undefined, unaccountedFile: place.file };
  }
  if (!isWithin(place.folder, project)) {
    return { source: "project", indexPath: undefined, unaccountedFile: place.folder };
  }
  return { source: "project", indexPath: declared, unaccountedFile: undefined };
}

/**
 * What is known of a command's one file. The index names no command. A project's `.claude/commands` entry whose real
 * file lies outside the project is named in Desktop's menu, and typing it refuses to send the document.
 */
function commandTrustOf(place: { readonly root: SkillDir; readonly file: string }): SkillTrust {
  const { project } = place.root;
  if (project === undefined) {
    return { source: "user", indexPath: undefined, unaccountedFile: undefined };
  }
  if (isWithin(place.file, project)) {
    return { source: "project", indexPath: undefined, unaccountedFile: undefined };
  }
  return { source: "project", indexPath: undefined, unaccountedFile: place.file };
}

/**
 * Every commands folder in precedence order: each workspace folder's `.claude` (belonging to the same project as
 * its skills), then the config folder's (the person's own).
 */
function commandDirsOf(options: {
  readonly workspace: readonly string[];
  readonly gitRoots: ReadonlySet<string>;
  readonly configDir: string | undefined;
}): readonly SkillDir[] {
  const repository = repositoryOf(options.workspace, options.gitRoots);
  const dirs: SkillDir[] = options.workspace.map((dir) => ({
    path: `${dir}${PATH_SEAM}${CLAUDE_DIR}${PATH_SEAM}${COMMANDS_DIR}`,
    project: repository ?? dir,
  }));
  if (options.configDir !== undefined) {
    dirs.push({ path: `${options.configDir}${PATH_SEAM}${COMMANDS_DIR}`, project: undefined });
  }
  return dirs;
}

export type { SkillDir, SkillTrust };
export {
  absolutePathOf,
  ancestorDirsOf,
  commandDirsOf,
  commandTrustOf,
  fileNameOf,
  namedDirOf,
  nativeSkillDirOf,
  ownSkillDirsOf,
  projectSkillDirsOf,
  SKILL_FILE,
  SKILLS_DIR,
  skillTrustOf,
  workspaceDirsOf,
};
