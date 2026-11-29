const HOST_AUTH_SELECTOR = "CLAUDE_CODE_HOST_AUTH_ENV_VAR";
/**
 * What Desktop hands the program it believes is Claude Code: the model credentials Claude Code reads (a gateway's
 * can ride in its custom headers), and the token of its messaging socket, which Claude Code itself keeps from the
 * commands it runs.
 */
const CREDENTIAL_KEYS: ReadonlySet<string> = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_FOUNDRY_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "AWS_BEARER_TOKEN_BEDROCK",
  HOST_AUTH_SELECTOR,
]);

/** Copies the child environment without the parent translator's Claude/door credentials. */
function stripChildCredentials(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const hostAuthKey = env[HOST_AUTH_SELECTOR];
  return Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined && entry[0] !== hostAuthKey && !CREDENTIAL_KEYS.has(entry[0]),
    ),
  );
}

export { stripChildCredentials };
