const HOST_AUTH_SELECTOR = "CLAUDE_CODE_HOST_AUTH_ENV_VAR";
const CREDENTIAL_KEYS: ReadonlySet<string> = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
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
