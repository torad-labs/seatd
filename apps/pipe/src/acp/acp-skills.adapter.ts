import { codeOf, messageOf } from "@seatd/protocol/thrown-error";
import { realPathOf } from "../adapters/host-files/real-path.adapter.ts";
import { logicalPathOf } from "./acp-memory.policy.ts";
import { skillIndexOf } from "./acp-skill-index.policy.ts";
import {
  DESKTOP_SKILL_MANIFEST_MAX_BYTES,
  disabledNamesOfManifestBytes,
} from "./acp-skill-manifest.policy.ts";
import {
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
 * Finds the Claude skills and slash commands on disk that Desktop offers in autocomplete: the person's own folders
 * first (the config folder's `skills`, `~/.agents/skills`, then the Desktop skills plugin's, its manifest disabling
 * some), then each workspace folder's `.claude/skills` and `.agents/skills` from the session's folder up to the
 * repository root, which belong to the project, and `.claude/commands/*.md` along the same walk. The startup index is
 * computed with the catalog, leaving out the workspace `.agents/skills` that `agy` reads itself. Missing folders
 * contribute nothing, and so does any the catalog's resolver refuses (everything in `agy`'s tree, a configured plugin
 * there included, or one a link leads into).
 */

const MANIFEST_FILE = "manifest.json";

type ManifestReadResult =
  | { readonly kind: "ok"; readonly disabled: ReadonlySet<string> }
  | { readonly kind: "absent" }
  | { readonly kind: "malformed" }
  | { readonly kind: "unreadable"; readonly error: unknown };

interface SkillCatalogOptions {
  readonly cwd: string;
  readonly configDir: string | undefined;
  readonly homeDir: string | undefined;
  readonly pluginDir: string | undefined;
  readonly maxTotalBodyBytes?: number | undefined;
  log?(line: string): void;
  /** How a path the catalog would read resolves: its real path, or none when it may not be read; else every path. */
  realPathOf?(path: string): Promise<string | undefined>;
}

interface SkillCatalog {
  load(): Promise<DiscoveredSkills>;
}

async function canonicalOf(path: string): Promise<string> {
  return (await realPathOf(path)) ?? logicalPathOf(path);
}

function canonicalNamedDirOf(value: string | undefined): Promise<string | undefined> {
  const named = namedDirOf(value);
  if (named === undefined) {
    return Promise.resolve(undefined);
  }
  return canonicalOf(named);
}

async function manifestDisabledOf(path: string, scan: SkillScanState): Promise<ManifestReadResult> {
  const file = await realFileOf(path, scan);
  if (file === undefined) {
    return { kind: "absent" };
  }
  let bytes: Uint8Array;
  try {
    bytes = await Bun.file(file)
      .slice(0, DESKTOP_SKILL_MANIFEST_MAX_BYTES + 1)
      .bytes();
  } catch (error: unknown) {
    if (codeOf(error) === "ENOENT") {
      return { kind: "absent" };
    }
    return { kind: "unreadable", error };
  }
  const disabled = disabledNamesOfManifestBytes(bytes);
  if (disabled === undefined) {
    return { kind: "malformed" };
  }
  return { kind: "ok", disabled };
}

/** The plugin skill names its manifest turns off; an absent or refused manifest turns none off and says nothing. */
async function disabledInPlugin(
  pluginDir: string,
  scan: SkillScanState,
  lastDisabled: Map<string, ReadonlySet<string>>,
): Promise<ReadonlySet<string>> {
  const manifestPath = `${pluginDir}/${MANIFEST_FILE}`;
  const result = await manifestDisabledOf(manifestPath, scan);
  if (result.kind === "ok") {
    lastDisabled.set(pluginDir, result.disabled);
    return result.disabled;
  }
  if (result.kind === "absent") {
    lastDisabled.delete(pluginDir);
    return NO_DISABLED;
  }
  if (result.kind === "malformed") {
    scan.log("seatd-pipe: malformed Desktop skills manifest; using all plugin skills");
    return NO_DISABLED;
  }
  scan.log(`seatd-pipe: could not read Desktop skills manifest ${manifestPath}: ${messageOf(result.error)}`);
  return lastDisabled.get(pluginDir) ?? NO_DISABLED;
}

async function loadCatalog(
  options: SkillCatalogOptions,
  scan: SkillScanState,
  lastDisabled: Map<string, ReadonlySet<string>>,
): Promise<DiscoveredSkills> {
  const cwd = await canonicalOf(options.cwd);
  const configDir = await canonicalNamedDirOf(options.configDir);
  const homeDir = await canonicalNamedDirOf(options.homeDir);
  const pluginDir = await canonicalNamedDirOf(options.pluginDir);
  const ancestors = ancestorDirsOf(cwd);
  const gitFlags = await Promise.all(ancestors.map(hasGitMarker));
  const gitRoots = new Set(ancestors.filter((_, at) => gitFlags[at] === true));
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
      disabled: await disabledInPlugin(pluginDir, scan, lastDisabled),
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
  const nativeRoots = nativeDeclared.filter((_, at) => nativeChecks[at] !== undefined);
  // Compared by folder and name alone, so the bodies read here take nothing from the catalog's cap.
  scan.retainedBodyBytes = 0;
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
  const reportedLargeRoots = new Set<string>();
  const lastDisabled = new Map<string, ReadonlySet<string>>();
  let hasReportedBodyCap = false;
  return {
    async load(): Promise<DiscoveredSkills> {
      const scan: SkillScanState = {
        reportedLargeRoots,
        retainedBodyBytes: 0,
        hasReportedBodyCap,
        maxTotalBodyBytes: options.maxTotalBodyBytes,
        log(line: string): void {
          options.log?.(line);
        },
        realPathOf: options.realPathOf ?? realPathOf,
      };
      try {
        return await loadCatalog(options, scan, lastDisabled);
      } finally {
        hasReportedBodyCap = hasReportedBodyCap || scan.hasReportedBodyCap;
      }
    },
  };
}

export type { SkillCatalog };
export { createSkillCatalog };
