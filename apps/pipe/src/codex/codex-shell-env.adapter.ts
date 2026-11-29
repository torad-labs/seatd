import { isJsonRecord } from "../acp/acp-json.policy.ts";

/*
 * Reads the variable-name patterns the user's Codex config already keeps out of the commands Codex runs
 * (`shell_environment_policy.exclude` in `$CODEX_HOME/config.toml`). A `-c` override replaces that whole list, so
 * the bridge adds its own pattern to these instead of dropping them.
 */

function codexHomeOf(env: Readonly<Record<string, string | undefined>>): string | undefined {
  if (env.CODEX_HOME !== undefined && env.CODEX_HOME.length > 0) {
    return env.CODEX_HOME;
  }
  if (env.HOME === undefined || env.HOME.length === 0) {
    return undefined;
  }
  return `${env.HOME}/.codex`;
}

/** The user's own exclude patterns, or none when the config is absent, unreadable or names none. */
async function readCodexShellExcludes(
  env: Readonly<Record<string, string | undefined>>,
): Promise<readonly string[]> {
  const home = codexHomeOf(env);
  if (home === undefined) {
    return [];
  }
  try {
    const config: unknown = Bun.TOML.parse(await Bun.file(`${home}/config.toml`).text());
    if (!(isJsonRecord(config) && isJsonRecord(config.shell_environment_policy))) {
      return [];
    }
    const excludes = config.shell_environment_policy.exclude;
    if (!Array.isArray(excludes)) {
      return [];
    }
    return excludes.filter((pattern): pattern is string => typeof pattern === "string");
  } catch {
    return [];
  }
}

export { readCodexShellExcludes };
