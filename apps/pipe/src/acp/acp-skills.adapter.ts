import { realPathOf } from "../adapters/host-files/real-path.adapter.ts";
import { describeError, errorCode } from "./acp-error.policy.ts";
import { skillIndexOf } from "./acp-skill-index.policy.ts";
import {
  DESKTOP_SKILL_MANIFEST_MAX_BYTES,
  disabledNamesOfManifestBytes,
} from "./acp-skill-manifest.policy.ts";
import {
  absolutePathOf,
  ancestorDirsOf,
  commandDirsOf,
  namedDirOf,
  nativeSkillDirOf,
  ownSkillDirsOf,
  projectSkillDirsOf,
  SKILLS_DIR,
  workspaceDirsOf,
} from "./acp-skill-roots.policy.ts";
import {
  hasGitMarker,
  NO_DISABLED,
  realDirectoryOf,
  realFileOf,
  type SkillRoot,
  type SkillScanState,
  scanCommands,
  scanSkills,
} from "./acp-skill-scan.adapter.ts";
import { commandOfLocalSkill, winningSkillsOf } from "./acp-skills.policy.ts";
import type { DiscoveredSkills } from "./acp-skills.types.ts";

/*
 * Finds the Claude skills and slash commands on disk that Desktop offers in autocomplete, in the places and
 * precedence Splice's Kotlin `ClaudeSkillCatalog` searches: the person's own folders first (the config folder's
 * `skills`, `~/.agents/skills`, then the Desktop skills plugin's, its manifest disabling some), then each workspace
 * folder's `.claude/skills` and `.agents/skills` from the session's folder up to the repository root, which belong
 * to the project, and `.claude/commands/*.md` along the same walk. The startup index is computed with the catalog,
 * leaving out the workspace `.agents/skills` that `agy` reads itself. Missing folders contribute nothing, and so
 * does any the catalog's resolver refuses (with `--agy-reads=off`, everything in `agy`'s tree, a configured plugin
 * there included, or one a link leads into).
 */

const MANIFEST_FILE = "manifest.json";

interface SkillCatalogOptions {
  readonly cwd: string;
  readonly configDir: string | undefined;
  readonly homeDir: string | undefined;
  readonly pluginDir: string | undefined;
  log?(line: string): void;
  /** How a path the catalog would read resolves: its real path, or none when it may not be read; else every path. */
  realPathOf?(path: string): Promise<string | undefined>;
}

interface SkillCatalog {
  load(): Promise<DiscoveredSkills>;
}

async function canonicalOf(path: string, baseDir: string): Promise<string> {
  return (await realPathOf(path)) ?? absolutePathOf(path, baseDir);
}

function canonicalNamedDirOf(value: string | undefined, baseDir: string): Promise<string | undefined> {
  const named = namedDirOf(value);
  if (named === undefined) {
    return Promise.resolve(undefined);
  }
  return canonicalOf(named, baseDir);
}

async function manifestDisabledOf(
  path: string,
  scan: SkillScanState,
): Promise<ReadonlySet<string> | undefined> {
  const file = await realFileOf(path, scan);
  if (file === undefined) {
    return undefined;
  }
  const bytes = await Bun.file(file)
    .slice(0, DESKTOP_SKILL_MANIFEST_MAX_BYTES + 1)
    .bytes()
    .catch((error: unknown) => {
      if (errorCode(error) !== "ENOENT") {
        scan.log(`seatd-pipe: could not read Desktop skills manifest ${file}: ${describeError(error)}`);
      }
    });
  if (bytes === undefined) {
    return undefined;
  }
  return disabledNamesOfManifestBytes(bytes);
}

/** The plugin skill names its manifest turns off; an absent manifest turns none off and says nothing. */
async function disabledInPlugin(pluginDir: string, scan: SkillScanState): Promise<ReadonlySet<string>> {
  // The resolver runs before anything touches the manifest, so one it refuses is never even statted.
  const manifestPath = await scan.realPathOf(`${pluginDir}/${MANIFEST_FILE}`);
  if (manifestPath === undefined) {
    return NO_DISABLED;
  }
  const disabled = await manifestDisabledOf(manifestPath, scan);
  if (disabled !== undefined) {
    return disabled;
  }
  scan.log("seatd-pipe: malformed Desktop skills manifest; using all plugin skills");
  return NO_DISABLED;
}

async function loadCatalog(options: SkillCatalogOptions, scan: SkillScanState): Promise<DiscoveredSkills> {
  scan.retainedBodyBytes = 0;
  const cwd = await canonicalOf(options.cwd, "/");
  const configDir = await canonicalNamedDirOf(options.configDir, cwd);
  const homeDir = await canonicalNamedDirOf(options.homeDir, cwd);
  const pluginDir = await canonicalNamedDirOf(options.pluginDir, cwd);
  const ancestors = ancestorDirsOf(cwd);
  const gitFlags = await Promise.all(ancestors.map(hasGitMarker));
  const gitRoots = new Set<string>();
  for (const [at, dir] of ancestors.entries()) {
    if (gitFlags[at] === true) {
      gitRoots.add(dir);
    }
  }
  const workspace = workspaceDirsOf({ ancestors, gitRoots, homeDir });
  const skillRoots: SkillRoot[] = ownSkillDirsOf({ configDir, homeDir }).map((path) => ({
    path,
    project: undefined,
    disabled: NO_DISABLED,
  }));
  if (pluginDir !== undefined && (await scan.realPathOf(pluginDir)) !== undefined) {
    skillRoots.push({
      path: `${pluginDir}/${SKILLS_DIR}`,
      project: undefined,
      disabled: await disabledInPlugin(pluginDir, scan),
    });
  }
  for (const dir of projectSkillDirsOf({ workspace, gitRoots })) {
    skillRoots.push({ ...dir, disabled: NO_DISABLED });
  }
  const skills = await scanSkills(skillRoots, scan);
  const commands = await scanCommands(commandDirsOf({ workspace, gitRoots, configDir }), scan);
  const all = winningSkillsOf([...skills, ...commands]);
  const nativeDeclared = workspace.map(nativeSkillDirOf);
  const nativeChecks = await Promise.all(nativeDeclared.map((path) => realDirectoryOf(path, scan)));
  const nativeRoots: string[] = [];
  for (const [at, path] of nativeDeclared.entries()) {
    if (nativeChecks[at] !== undefined) {
      nativeRoots.push(path);
    }
  }
  const nativeSkills = await scanSkills(
    nativeRoots.map((path) => ({ path, project: undefined, disabled: NO_DISABLED })),
    scan,
  );
  return {
    commands: all.filter((skill) => skill.isUserInvocable).map(commandOfLocalSkill),
    skillNames: all
      .filter((skill) => skill.folder !== undefined && skill.isUserInvocable)
      .map((skill) => skill.name),
    index: skillIndexOf({ skills: all, nativeRoots, nativeSkills }),
  };
}

/**
 * A catalog a session keeps, so `reload_skills` rescans the same places (and a crowded folder logs its cap once
 * across every rescan). `configDir` is Claude's config folder; `homeDir` bounds the ancestor walk and gives
 * `~/.agents/skills`; `pluginDir` is Desktop's skills plugin, when one is named.
 */
function createSkillCatalog(options: SkillCatalogOptions): SkillCatalog {
  const scan: SkillScanState = {
    reportedLargeRoots: new Set<string>(),
    retainedBodyBytes: 0,
    log(line: string): void {
      options.log?.(line);
    },
    realPathOf: options.realPathOf ?? realPathOf,
  };
  return {
    load(): Promise<DiscoveredSkills> {
      return loadCatalog(options, scan);
    },
  };
}

/** One discovery pass, for a caller that keeps no catalog of its own. */
function discoverClaudeSkills(options: SkillCatalogOptions): Promise<DiscoveredSkills> {
  return createSkillCatalog(options).load();
}

export type { SkillCatalog, SkillCatalogOptions };
export { createSkillCatalog, discoverClaudeSkills };
