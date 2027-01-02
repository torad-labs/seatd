import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { codeOf } from "@seatd/protocol/thrown-error";
import { logicalPathOf } from "../../acp/acp-memory.policy.ts";
import { skillPromptOf, typedNameOf } from "../../acp/acp-skill-invocation.policy.ts";
import {
  DESKTOP_SKILL_MANIFEST_MAX_BYTES,
  disabledNamesOfManifestBytes,
} from "../../acp/acp-skill-manifest.policy.ts";
import {
  SKILL_BODY_MAX_BYTES,
  skillBodyOf,
  skillDocumentOf,
  skillTextOfBytes,
} from "../../acp/acp-skill-markdown.policy.ts";
import {
  ancestorDirsOf,
  commandDirsOf,
  commandTrustOf,
  namedDirOf,
  ownSkillDirsOf,
  projectSkillDirsOf,
  SKILL_FILE,
  SKILLS_DIR,
  type SkillDir,
  type SkillTrust,
  skillTrustOf,
  workspaceDirsOf,
} from "../../acp/acp-skill-roots.policy.ts";
import { commandOfLocalSkill, skillItemOf, validSkillNameOf } from "../../acp/acp-skills.policy.ts";
import type { AgyCommand } from "../../acp/acp-skills.types.ts";

/*
 * A Claude skill or command the person types as `/name args`, read as the line is sent: the one entry of that name,
 * looked for in the order the skill catalog reads them (the person's own skills, Desktop's skills plugin, the
 * project's, then commands), and kept nowhere. A project's entry that leads outside the project is not sent, as the
 * catalog sends none.
 */

/** Where the person's Claude setup is. Nothing of it is read without a folder for each. */
interface ClaudePlaces {
  /** Claude Code's config folder (`CLAUDE_CONFIG_DIR`, else `~/.claude`). */
  readonly configDir: string | undefined;
  readonly homeDir: string | undefined;
  /** Desktop's skills plugin, when Desktop names one. */
  readonly pluginDir: string | undefined;
}

interface Found {
  readonly file: string;
  readonly size: number;
  readonly folder: string | undefined;
  readonly root: SkillDir;
  readonly trust: SkillTrust;
}

/** What a path that leads nowhere readable throws; anything else is a fault and goes on up. */
const ABSENT: ReadonlySet<string> = new Set([
  "ENOENT",
  "ENOTDIR",
  "EACCES",
  "EPERM",
  "ELOOP",
  "ENAMETOOLONG",
]);
const COMMAND_SUFFIX = ".md";
const GIT_MARKER = ".git";
const MANIFEST_FILE = "manifest.json";
const NONE: ReadonlySet<string> = new Set();
const READ_ONLY_NO_FOLLOW: number = constants.O_RDONLY + constants.O_NOFOLLOW + constants.O_NONBLOCK;

/** Where a path leads, links followed, and what is there; nothing when it leads nowhere that may be read. */
function realOf(
  path: string,
):
  | { readonly real: string; readonly isFile: boolean; readonly isFolder: boolean; readonly size: number }
  | undefined {
  try {
    const real = realpathSync(path);
    const stat = statSync(real);
    return { real, isFile: stat.isFile(), isFolder: stat.isDirectory(), size: stat.size };
  } catch (error: unknown) {
    if (ABSENT.has(codeOf(error) ?? "")) {
      return undefined;
    }
    throw error;
  }
}

function canonicalOf(path: string): string {
  return realOf(path)?.real ?? logicalPathOf(path);
}

function namedOf(value: string | undefined): string | undefined {
  const named = namedDirOf(value);
  if (named === undefined) {
    return undefined;
  }
  return canonicalOf(named);
}

/**
 * The first `limit` bytes of a file; none when what is there now is no plain file. It is opened without waiting and
 * without following a link, so a pipe or a link put in its place since it was looked at is not read.
 */
function headOf(file: string, limit: number): Uint8Array {
  const bytes = new Uint8Array(limit);
  const descriptor = openSync(file, READ_ONLY_NO_FOLLOW);
  try {
    if (!fstatSync(descriptor).isFile()) {
      return bytes.subarray(0, 0);
    }
    let length = 0;
    while (length < limit) {
      const read = readSync(descriptor, bytes, length, limit - length, null);
      if (read === 0) {
        break;
      }
      length += read;
    }
    return bytes.subarray(0, length);
  } finally {
    closeSync(descriptor);
  }
}

/** The names Desktop's skills plugin turns off; an absent or unreadable manifest turns none off. */
function disabledIn(pluginDir: string): ReadonlySet<string> {
  const manifest = realOf(`${pluginDir}/${MANIFEST_FILE}`);
  if (manifest?.isFile !== true) {
    return NONE;
  }
  return disabledNamesOfManifestBytes(headOf(manifest.real, DESKTOP_SKILL_MANIFEST_MAX_BYTES + 1)) ?? NONE;
}

function skillIn(root: SkillDir, name: string): Found | undefined {
  const folder = realOf(`${root.path}/${name}`);
  if (folder?.isFolder !== true) {
    return undefined;
  }
  const file = realOf(`${folder.real}/${SKILL_FILE}`);
  if (file?.isFile !== true) {
    return undefined;
  }
  const trust = skillTrustOf({ root, entryName: name, folder: folder.real, file: file.real });
  return { file: file.real, size: file.size, folder: folder.real, root, trust };
}

function commandIn(root: SkillDir, name: string): Found | undefined {
  const file = realOf(`${root.path}/${name}${COMMAND_SUFFIX}`);
  if (file?.isFile !== true) {
    return undefined;
  }
  return {
    file: file.real,
    size: file.size,
    folder: undefined,
    root,
    trust: commandTrustOf({ root, file: file.real }),
  };
}

/** The entry as typed: a command when it answers to `name`; `false` when it takes the name but may not be typed. */
function entryOf(found: Found, name: string): AgyCommand | false | undefined {
  const limit = Math.min(found.size, SKILL_BODY_MAX_BYTES);
  const document = skillDocumentOf(skillTextOfBytes(headOf(found.file, limit)), found.size > limit);
  let body: string | undefined;
  if (found.trust.unaccountedFile === undefined) {
    body = skillBodyOf(document, found.file);
  }
  const skill = skillItemOf({
    metadata: document,
    body,
    file: found.file,
    folder: found.folder,
    root: found.root.path,
    ...found.trust,
    fallbackName: name,
  });
  if (skill.name !== name) {
    return undefined;
  }
  if (!skill.isUserInvocable) {
    return false;
  }
  return commandOfLocalSkill(skill);
}

/**
 * The first entry that answers to `name`, skills before commands, each in the catalog's order; one whose document
 * lies outside the project only when no other answers, as the catalog ranks them.
 */
function typedEntryOf(name: string, cwd: string, places: ClaudePlaces): AgyCommand | undefined {
  const configDir = namedOf(places.configDir);
  const homeDir = namedOf(places.homeDir);
  const pluginDir = namedOf(places.pluginDir);
  const ancestors = ancestorDirsOf(canonicalOf(cwd));
  const gitRoots = new Set(ancestors.filter((dir) => realOf(`${dir}/${GIT_MARKER}`) !== undefined));
  const workspace = workspaceDirsOf({ ancestors, gitRoots, homeDir });
  const skillRoots: SkillDir[] = ownSkillDirsOf({ configDir, homeDir }).map((path) => ({
    path,
    project: undefined,
  }));
  if (pluginDir !== undefined && realOf(pluginDir) !== undefined && !disabledIn(pluginDir).has(name)) {
    skillRoots.push({ path: `${pluginDir}/${SKILLS_DIR}`, project: undefined });
  }
  skillRoots.push(...projectSkillDirsOf({ workspace, gitRoots }));
  const looks = [
    ...skillRoots.map((root) => (): Found | undefined => skillIn(root, name)),
    ...commandDirsOf({ workspace, gitRoots, configDir }).map(
      (root) => (): Found | undefined => commandIn(root, name),
    ),
  ];
  let outside: AgyCommand | undefined;
  for (const look of looks) {
    const found = look();
    const entry = found && entryOf(found, name);
    if (entry === false) {
      return outside;
    }
    if (entry?.unaccountedFile === undefined && entry !== undefined) {
      return entry;
    }
    outside ??= entry;
  }
  return outside;
}

/**
 * What a typed `/name args` is sent as when `name` is one of the person's Claude skills or commands: the entry's
 * prompt, read now. `undefined` leaves the line as typed, for AGY: a name nothing answers to, or ordinary text.
 */
function typedSkillPromptOf(text: string, cwd: string, places: ClaudePlaces): string | undefined {
  const name = typedNameOf(text);
  if (name === undefined || validSkillNameOf(name) !== name) {
    return undefined;
  }
  const entry = typedEntryOf(name, cwd, places);
  if (entry === undefined) {
    return undefined;
  }
  return skillPromptOf(text, [entry]);
}

export type { ClaudePlaces };
export { typedSkillPromptOf };
