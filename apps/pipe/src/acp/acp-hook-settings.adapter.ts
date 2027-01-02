import { codeOf, messageOf } from "@seatd/protocol/thrown-error";
import { realPathOf } from "../adapters/host-files/real-path.adapter.ts";
import type { HookTable } from "./acp-hook.types.ts";
import {
  brokenMatchersOf,
  hookTableOf,
  keptSourcesOf,
  mergeHookSources,
  type SettingsScope,
  type SettingsSource,
} from "./acp-hook-settings.policy.ts";
import { parseJsonRecordLine } from "./acp-json.policy.ts";
import { isInsideFolder } from "./acp-memory.policy.ts";
import { isWorkspaceTrusted, readBoundedFile } from "./acp-workspace-trust.adapter.ts";

/*
 * Reads Claude Code settings files for `seatd-pipe --claude-hook` in order: managed (`managed-settings.json` and
 * `managed-settings.d/*.json`), user (`<config>/settings.json`), project (`<cwd>/.claude/settings.json`) and local
 * (`<cwd>/.claude/settings.local.json`). Project/local hooks run only in workspaces trusted in Claude Code's trust
 * store (`hasTrustDialogAccepted: true`) and confined to `cwd`. They are read again for each hook AGY runs.
 */

/** Where Claude Code's managed settings live, on Linux and on macOS. */
const MANAGED_SETTINGS_FOLDERS: readonly string[] = [
  "/etc/claude-code",
  "/Library/Application Support/ClaudeCode",
];
const DROP_IN_FOLDER = "managed-settings.d";
const DROP_IN_NAMES = new Bun.Glob("*.json");
const MAX_SETTINGS_BYTES = 1_048_576;
const ABSENT_DIR_CODES = new Set(["ENOENT", "ENOTDIR", "EACCES", "EPERM"]);

type ResolvePath = (path: string) => Promise<string | undefined>;

interface HookSettingsPlaces {
  readonly cwd: string;
  /** The managed settings folders; Claude Code's own when left out. */
  readonly managedFolders?: readonly string[] | undefined;
  /** Claude Code's config folder (`CLAUDE_CONFIG_DIR`, else `~/.claude`). */
  readonly configDir: string | undefined;
  /** The user's home folder, used to locate `~/.claude.json` for workspace trust checks. */
  readonly homeDir?: string | undefined;
  log(line: string): void;
  /** The real path a settings file is read at, or none when it may not be read. */
  readonly resolve: ResolvePath;
}

async function textAt(
  path: string,
  options: { readonly confinedTo?: string | undefined; readonly resolve: ResolvePath },
): Promise<string | undefined> {
  const real = await options.resolve(path);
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
    readonly confinedTo?: string | undefined;
    log(line: string): void;
    readonly resolve: ResolvePath;
  },
): Promise<SettingsSource> {
  const text = await textAt(path, { confinedTo: options.confinedTo, resolve: options.resolve });
  const settings = parseJsonRecordLine(text ?? "");
  if (text !== undefined && settings === undefined) {
    options.log(`seatd-pipe: ${path} is not a JSON object; its hooks are not run`);
  }
  return { origin: path, scope: options.scope, settings };
}

/** A managed folder's `managed-settings.json`, then its drop-ins in name order (hidden ones left out). */
async function managedPathsOf(
  folder: string,
  options: {
    readonly resolve: ResolvePath;
    log(line: string): void;
  },
): Promise<readonly string[]> {
  const base = `${folder}/managed-settings.json`;
  const dropInFolder = await options.resolve(`${folder}/${DROP_IN_FOLDER}`);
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
    const code = codeOf(error);
    if (code === undefined || !ABSENT_DIR_CODES.has(code)) {
      options.log(`seatd-pipe: could not scan managed settings ${dropInFolder}: ${messageOf(error)}`);
    }
  }
  dropIns.sort((left, right) => left.localeCompare(right, "en"));
  return [base, ...dropIns.map((name) => `${folder}/${DROP_IN_FOLDER}/${name}`)];
}

async function hasAnyFile(paths: readonly string[], log: (line: string) => void): Promise<boolean> {
  const checks = await Promise.all(
    paths.map((path) =>
      Bun.file(path)
        .exists()
        .catch((error: unknown) => {
          const code = codeOf(error);
          if (code === undefined || !ABSENT_DIR_CODES.has(code)) {
            log(`seatd-pipe: could not check settings file ${path}: ${messageOf(error)}`);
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
  const projectPaths = [`${cwd}/.claude/settings.json`, `${cwd}/.claude/settings.local.json`] as const;
  const [managedPaths, hasProject] = await Promise.all([
    Promise.all(folders.map((folder) => managedPathsOf(folder, { resolve, log }))).then((groups) =>
      groups.flat(),
    ),
    hasAnyFile(projectPaths, log),
  ]);
  const projectSources: Promise<SettingsSource>[] = [];
  // Claude Code's trust store can be large: it is read only for a project that has settings of its own.
  if (hasProject && (await isWorkspaceTrusted({ realCwd, configDir, homeDir: places.homeDir, resolve }))) {
    projectSources.push(
      fileSource(projectPaths[0], { scope: "project", confinedTo: realCwd, log, resolve }),
      fileSource(projectPaths[1], { scope: "local", confinedTo: realCwd, log, resolve }),
    );
  } else if (hasProject) {
    log(`seatd-pipe: skipped project hooks: Claude Code's trust store does not mark ${cwd} trusted`);
  }
  const userSources: Promise<SettingsSource>[] = [];
  if (configDir?.startsWith("/") === true) {
    userSources.push(fileSource(`${configDir}/settings.json`, { scope: "user", log, resolve }));
  }
  return await Promise.all([
    ...managedPaths.map((path) => fileSource(path, { scope: "managed", log, resolve })),
    ...userSources,
    ...projectSources,
  ]);
}

/** The hook table, every source's hooks merged as Claude Code merges them. */
async function readHookSettings(places: HookSettingsPlaces): Promise<HookTable> {
  const sources = await readSettingsSources(places);
  for (const { origin, settings } of keptSourcesOf(sources)) {
    for (const matcher of brokenMatchersOf(hookTableOf(settings))) {
      places.log(
        `seatd-pipe: the hook matcher ${JSON.stringify(matcher)} in ${origin} is not a regular expression; its hooks are not run`,
      );
    }
  }
  return mergeHookSources(sources);
}

export { readHookSettings };
