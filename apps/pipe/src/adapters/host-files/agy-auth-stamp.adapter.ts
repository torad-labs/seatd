import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "./agy-folder.policy.ts";

/*
 * Reads non-secret filesystem metadata that AGY updates when the signed-in account changes (`agy login` / `agy logout`):
 * - `credential-user-scope` (opaque active account scope hash + mtime)
 * - `~/.gemini/antigravity-unified-session` (unified sign-in sentinel mtime)
 * - `~/.gemini/antigravity-cli/cache/onboarding.json` (onboarding marker mtime)
 *
 * Never reads tokens, secrets, or OS keyring entries. Used by the Layer-0 pipe supervisor (`apps/pipe/src/pipe/`)
 * so idle AGY tabs pick up a newly signed-in account on the next turn without restarting Claude Desktop.
 */

const MAX_SCOPE_BYTES = 256;

function regularPathOf(path: string): string | undefined {
  try {
    if (!existsSync(path)) {
      return undefined;
    }
    const resolved = realpathSync(path);
    if (resolved !== path) {
      return undefined;
    }
    return resolved;
  } catch (error: unknown) {
    if (!(error instanceof Error)) {
      throw error;
    }
    return undefined;
  }
}

function mtimePartOf(label: string, path: string): string | undefined {
  const verified = regularPathOf(path);
  if (verified === undefined) {
    return undefined;
  }
  try {
    const stat = statSync(verified);
    if (!stat.isFile()) {
      return undefined;
    }
    return `${label}=${Math.trunc(stat.mtimeMs)}:${stat.size}`;
  } catch (error: unknown) {
    if (!(error instanceof Error)) {
      throw error;
    }
    return undefined;
  }
}

function scopePartOf(path: string): string | undefined {
  const verified = regularPathOf(path);
  if (verified === undefined) {
    return undefined;
  }
  try {
    const stat = statSync(verified);
    if (!stat.isFile() || stat.size > MAX_SCOPE_BYTES) {
      return undefined;
    }
    const value = readFileSync(verified, "utf8").trim();
    return `scope=${value}@${Math.trunc(stat.mtimeMs)}`;
  } catch (error: unknown) {
    if (!(error instanceof Error)) {
      throw error;
    }
    return undefined;
  }
}

function scopePathsOf(home: string, env: Readonly<Record<string, string | undefined>>): readonly string[] {
  const xdgConfig = env.XDG_CONFIG_HOME;
  let configBase = join(home, ".config");
  if (xdgConfig?.startsWith("/") === true) {
    configBase = xdgConfig;
  }
  return [
    join(configBase, "antigravity/credential-user-scope"),
    join(home, "Library/Application Support/antigravity/credential-user-scope"),
  ];
}

/** A deterministic non-secret stamp of AGY's current sign-in markers on disk, or undefined if none exist. */
function readAgyAuthStamp(
  env: Readonly<Record<string, string | undefined>>,
  relativeMarkers: readonly string[] = [],
): string | undefined {
  const rawHome = env.HOME;
  if (rawHome === undefined || rawHome.length === 0) {
    return undefined;
  }
  let home: string;
  try {
    home = realpathSync(rawHome);
  } catch (error: unknown) {
    if (!(error instanceof Error)) {
      throw error;
    }
    return undefined;
  }
  const parts: string[] = [];
  for (const scopePath of scopePathsOf(home, env)) {
    const scope = scopePartOf(scopePath);
    if (scope !== undefined) {
      parts.push(scope);
      break;
    }
  }
  for (const relative of relativeMarkers) {
    const part = mtimePartOf(relative, join(home, relative));
    if (part !== undefined) {
      parts.push(part);
    }
  }
  if (parts.length === 0) {
    return undefined;
  }
  return parts.join(";");
}

export { readAgyAuthStamp };
