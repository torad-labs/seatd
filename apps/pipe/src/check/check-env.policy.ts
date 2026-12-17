import { isInSeatdNamespace } from "@seatd/protocol/seatd-environment";

/*
 * The one environment every process a check run starts is given: the person's, less what would tie the run to a
 * session or a seat that is running (Desktop's and Claude Code's session variables, a Splice peer's, Claude's
 * credentials, and every name in seatd's namespace, a seat's identity and token among them). The translator and
 * the agent's own delete start from it, so no process of a check is handed more than the translator. It is made only
 * here: its variables sit under a key no other module can name, so a run cannot be given the raw environment.
 */

/** Names that tie a process to a running Desktop session, a Claude Code session, a Splice peer or Claude's login. */
const SESSION_VARIABLES = /^(?:CLAUDE_CODE_|CLAUDECODE|CLAUDE_AGENT|SPLICE_|ANTHROPIC_)/u;
const VARIABLES: unique symbol = Symbol("check environment");

/** The environment a check run's processes start from; made by `checkEnvOf` alone. */
interface CheckEnv {
  readonly [VARIABLES]: Readonly<Record<string, string>>;
}

/** `env` less every variable that ties a process to a running session or seat. */
function checkEnvOf(env: Readonly<Record<string, string | undefined>>): CheckEnv {
  const kept: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && !SESSION_VARIABLES.test(name) && !isInSeatdNamespace(name)) {
      kept[name] = value;
    }
  }
  return { [VARIABLES]: kept };
}

/** The variables of a check run's environment. */
function variablesOf(env: CheckEnv): Readonly<Record<string, string>> {
  return env[VARIABLES];
}

/** One variable of a check run's environment, or undefined when the person's environment has none. */
function variableOf(env: CheckEnv, name: string): string | undefined {
  const variables = env[VARIABLES];
  if (!Object.hasOwn(variables, name)) {
    return undefined;
  }
  return variables[name];
}

export type { CheckEnv };
export { checkEnvOf, variableOf, variablesOf };
