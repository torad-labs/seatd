import { highestSemverOf, standInVersionOf } from "./acp-args.policy.ts";

/*
 * Discovers the newest installed Claude Code version on the host as a fallback when `--stands-in-for` does not
 * carry a semver path segment. Prefers Claude Desktop's bundled Claude Code directories before falling back to
 * the standalone CLI versions directory so a newer CLI auto-update never triggers Desktop's version mismatch.
 */

function desktopVersionDirsOf(home: string): readonly string[] {
  return [
    `${home}/.config/claude-splice/Claude-3p/claude-code`,
    `${home}/.config/Claude/claude-code`,
    `${home}/Library/Application Support/Claude/claude-code`,
  ];
}

function cliVersionDirsOf(home: string): readonly string[] {
  return [`${home}/.local/share/claude/versions`];
}

async function scanDirNames(dir: string): Promise<readonly string[]> {
  const names: string[] = [];
  try {
    const glob = new Bun.Glob("*");
    for await (const entry of glob.scan({ cwd: dir, onlyFiles: false })) {
      names.push(entry);
    }
  } catch {
    // Missing or unreadable version directory; ignore.
  }
  return names;
}

async function highestVersionInDirs(dirs: readonly string[]): Promise<string | undefined> {
  const batches = await Promise.all(dirs.map((dir) => scanDirNames(dir)));
  return highestSemverOf(batches.flat());
}

/** Resolves installed Claude Code `X.Y.Z` under `env.HOME` (Desktop bundle first, then CLI versions fallback). */
async function resolveInstalledClaudeVersion(
  env: Record<string, string | undefined>,
): Promise<string | undefined> {
  const home = env.HOME;
  if (home === undefined || home.length === 0) {
    return undefined;
  }
  const fromDesktop = await highestVersionInDirs(desktopVersionDirsOf(home));
  if (fromDesktop !== undefined) {
    return fromDesktop;
  }
  return await highestVersionInDirs(cliVersionDirsOf(home));
}

/** Resolves the fallback Claude Code version only when `--stands-in-for` in `argv` carries no semver. */
async function resolveFallbackClaudeVersion(
  argv: readonly string[],
  env: Record<string, string | undefined>,
): Promise<string | undefined> {
  if (standInVersionOf(argv) !== undefined) {
    return undefined;
  }
  return await resolveInstalledClaudeVersion(env);
}

export { resolveFallbackClaudeVersion, resolveInstalledClaudeVersion };
