import { realPathOf } from "../adapters/host-files/real-path.adapter.ts";
import type { JsonRecord } from "./acp.types.ts";
import { describeError, errorCode } from "./acp-error.policy.ts";
import type { HookTable } from "./acp-hook-edge.types.ts";
import {
  brokenMatchersOf,
  hookTableOf,
  jsonObjectOf,
  keptSourcesOf,
  mergeHookSources,
  type SettingsScope,
  type SettingsSource,
  settingsFlagValuesOf,
} from "./acp-hook-settings.policy.ts";
import { hooksListingOf } from "./acp-hooks-listing.policy.ts";
import { isInsideFolder } from "./acp-memory.policy.ts";
import { isWorkspaceTrusted, readBoundedFile } from "./acp-workspace-trust.adapter.ts";

/*
 * Reads Claude Code settings files for `seatd-pipe --agy` hooks in order: managed (`managed-settings.json` and
 * `managed-settings.d/*.json`), user (`<config>/settings.json`), project (`<cwd>/.claude/settings.json`), local
 * (`<cwd>/.claude/settings.local.json`), Desktop's `--settings`, and `--extra-settings`. Project/local hooks run only
 * in workspaces trusted in Claude Code's trust store (`hasTrustDialogAccepted: true`) and confined to `cwd`.
 */

/** Where Claude Code's managed settings live, on Linux and on macOS. */
const MANAGED_SETTINGS_FOLDERS: readonly string[] = [
  "/etc/claude-code",
  "/Library/Application Support/ClaudeCode",
];
const DROP_IN_FOLDER = "managed-settings.d";
const DROP_IN_NAMES = new Bun.Glob("*.json");
const INLINE_JSON_START = "{";
const MAX_SETTINGS_BYTES = 1_048_576;
const ABSENT_DIR_CODES = new Set(["ENOENT", "ENOTDIR", "EACCES", "EPERM"]);

interface HookSettingsPlaces {
  readonly cwd: string;
  /** The managed settings folders; Claude Code's own when left out. */
  readonly managedFolders?: readonly string[] | undefined;
  /** Claude Code's config folder (`CLAUDE_CONFIG_DIR`, else `~/.claude`). */
  readonly configDir: string | undefined;
  /** The user's home folder, used to locate `~/.claude.json` for workspace trust checks. */
  readonly homeDir?: string | undefined;
  /** Explicit workspace trust override (for tests or callers that already verified trust). */
  readonly isProjectTrusted?: boolean | undefined;
  /** Claude's own arguments, where Desktop's `--settings` is. */
  readonly claudeArgs: readonly string[];
  readonly extraSettingsPaths: readonly string[];
  log(line: string): void;
  /** The real path a settings file is read at, or none when it may not be read; every path's own when left out. */
  resolve?(path: string): Promise<string | undefined>;
}

function absoluteOf(path: string, cwd: string): string {
  if (path.startsWith("/")) {
    return path;
  }
  return `${cwd}/${path}`;
}

async function textAt(
  path: string,
  options: {
    readonly confinedTo?: string | undefined;
    readonly resolve?: ((path: string) => Promise<string | undefined>) | undefined;
  },
): Promise<string | undefined> {
  let real: string | undefined = path;
  if (options.resolve !== undefined) {
    real = await options.resolve(path);
  } else if (options.confinedTo !== undefined) {
    real = await realPathOf(path);
  }
  if (real === undefined) {
    return undefined;
  }
  if (options.confinedTo !== undefined && !isInsideFolder(real, options.confinedTo)) {
    return undefined;
  }
  return await readBoundedFile(real, MAX_SETTINGS_BYTES);
}

async function fileSource(
  path: string,
  options: {
    readonly scope: SettingsScope;
    readonly isNamed?: boolean;
    readonly confinedTo?: string | undefined;
    log(line: string): void;
    resolve?: ((path: string) => Promise<string | undefined>) | undefined;
  },
): Promise<SettingsSource> {
  const text = await textAt(path, { confinedTo: options.confinedTo, resolve: options.resolve });
  const settings = jsonObjectOf(text);
  if (text === undefined && options.isNamed === true) {
    options.log(`seatd-pipe: ${path} was given as settings but cannot be read; its hooks are not run`);
  } else if (text !== undefined && settings === undefined) {
    options.log(`seatd-pipe: ${path} is not a JSON object; its hooks are not run`);
  }
  return { origin: path, isManaged: options.scope === "managed", scope: options.scope, settings };
}

/** A managed folder's `managed-settings.json`, then its drop-ins in name order (hidden ones left out). */
async function managedPathsOf(
  folder: string,
  options: {
    readonly resolve: ((path: string) => Promise<string | undefined>) | undefined;
    log(line: string): void;
  },
): Promise<readonly string[]> {
  const base = `${folder}/managed-settings.json`;
  let dropInFolder: string | undefined = `${folder}/${DROP_IN_FOLDER}`;
  if (options.resolve !== undefined) {
    dropInFolder = await options.resolve(dropInFolder);
  }
  if (dropInFolder === undefined) {
    return [base];
  }
  const dropIns: string[] = [];
  try {
    for await (const name of DROP_IN_NAMES.scan({ cwd: dropInFolder, dot: false })) {
      dropIns.push(name);
    }
  } catch (error: unknown) {
    // No drop-in folder: the base file alone.
    const code = errorCode(error);
    if (code === undefined || !ABSENT_DIR_CODES.has(code)) {
      options.log(`seatd-pipe: could not scan managed settings ${dropInFolder}: ${describeError(error)}`);
    }
  }
  dropIns.sort((left, right) => left.localeCompare(right, "en"));
  return [base, ...dropIns.map((name) => `${folder}/${DROP_IN_FOLDER}/${name}`)];
}

function flagSource(value: string, places: HookSettingsPlaces): Promise<SettingsSource> {
  if (!value.trimStart().startsWith(INLINE_JSON_START)) {
    return fileSource(absoluteOf(value, places.cwd), {
      scope: "extra",
      isNamed: true,
      log: places.log,
      resolve: places.resolve,
    });
  }
  const settings = jsonObjectOf(value);
  if (settings === undefined) {
    places.log("seatd-pipe: an inline --settings value is not a JSON object; its hooks are not run");
  }
  return Promise.resolve({ origin: "--settings", isManaged: false, scope: "extra", settings });
}

async function hasAnyFile(paths: readonly string[], log: (line: string) => void): Promise<boolean> {
  const checks = await Promise.all(
    paths.map((path) =>
      Bun.file(path)
        .exists()
        .catch((error: unknown) => {
          const code = errorCode(error);
          if (code === undefined || !ABSENT_DIR_CODES.has(code)) {
            log(`seatd-pipe: could not check settings file ${path}: ${describeError(error)}`);
          }
          return false;
        }),
    ),
  );
  return checks.some(Boolean);
}

/** Every settings source the session's hooks come from, in Claude Code's order. */
async function readSettingsSources(places: HookSettingsPlaces): Promise<readonly SettingsSource[]> {
  const { cwd, configDir, log, resolve } = places;
  const realCwd = (await realPathOf(cwd)) ?? cwd;
  const folders = places.managedFolders ?? MANAGED_SETTINGS_FOLDERS;
  const [managedPaths, trusted] = await Promise.all([
    Promise.all(folders.map((folder) => managedPathsOf(folder, { resolve, log }))).then((groups) =>
      groups.flat(),
    ),
    isWorkspaceTrusted({
      cwd,
      realCwd,
      configDir,
      homeDir: places.homeDir,
      isProjectTrusted: places.isProjectTrusted,
      resolve,
    }),
  ]);
  const projectPaths = [`${cwd}/.claude/settings.json`, `${cwd}/.claude/settings.local.json`] as const;
  const projectSources: Promise<SettingsSource>[] = [];
  if (trusted) {
    projectSources.push(
      fileSource(projectPaths[0], { scope: "project", confinedTo: realCwd, log, resolve }),
      fileSource(projectPaths[1], { scope: "local", confinedTo: realCwd, log, resolve }),
    );
  } else if (await hasAnyFile(projectPaths, log)) {
    log(`seatd-pipe: skipped project hooks in untrusted workspace ${cwd}`);
  }
  const userSources: Promise<SettingsSource>[] = [];
  if (configDir?.startsWith("/") === true) {
    userSources.push(fileSource(`${configDir}/settings.json`, { scope: "user", log, resolve }));
  }
  return await Promise.all([
    ...managedPaths.map((path) => fileSource(path, { scope: "managed", log, resolve })),
    ...userSources,
    ...projectSources,
    ...settingsFlagValuesOf(places.claudeArgs).map((value) => flagSource(value, places)),
    ...places.extraSettingsPaths.map((path) =>
      fileSource(absoluteOf(path, cwd), { scope: "extra", isNamed: true, log, resolve }),
    ),
  ]);
}

/** The session's hook table, every source's hooks merged as Claude Code merges them, and what Desktop is told of it. */
async function readHookSettings(
  places: HookSettingsPlaces,
): Promise<{ readonly table: HookTable; readonly listing: JsonRecord }> {
  const sources = await readSettingsSources(places);
  for (const { origin, settings } of keptSourcesOf(sources)) {
    for (const matcher of brokenMatchersOf(hookTableOf(settings))) {
      places.log(
        `seatd-pipe: the hook matcher ${JSON.stringify(matcher)} in ${origin} is not a regular expression; its hooks are not run`,
      );
    }
  }
  return { table: mergeHookSources(sources), listing: hooksListingOf(sources) };
}

export type { HookSettingsPlaces };
export { readHookSettings };
