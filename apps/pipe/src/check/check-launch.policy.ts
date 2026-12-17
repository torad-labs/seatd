import type { SelfCommand } from "@seatd/pipe-plan/local-plan";
import { isInSeatdNamespace } from "@seatd/protocol/seatd-environment";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import type { AgentCheck } from "./check-data.types.ts";

/*
 * How a check run starts the translator: as Desktop starts it for a session on the agent, from this build, with the
 * agent check's launch arguments, in a folder of the run's own. The environment keeps what the agent needs (its
 * login lives in the person's home) and drops what would tie the run to a session or seat that is running: Desktop's
 * and Claude Code's session variables, seatd's own, and Claude's credentials. Claude's config folder is the run's,
 * so no hook, setting or session record of the person's is read or written.
 */

/**
 * Names that tie a process to a running Desktop session, a Claude Code session or a Splice peer; seatd's own, which tie
 * it to a seat, are every name in seatd's namespace (`isInSeatdNamespace`).
 */
const SESSION_VARIABLES = /^(?:CLAUDE_CODE_|CLAUDECODE|CLAUDE_AGENT|SPLICE_|ANTHROPIC_)/u;
const PATH_VARIABLE = "PATH";
const CONFIG_FOLDER_VARIABLE = "CLAUDE_CONFIG_DIR";
/** Set on the check's own translator, so its start never asks for a check of its own. */
const CHECK_RUN_VARIABLE: string = SEATD_VARIABLE.agentCheckRun.current;
const RECORDER_SELF_VARIABLE: string = SEATD_VARIABLE.checkRecordSelf.current;
const RECORDER_LEAD_VARIABLE: string = SEATD_VARIABLE.checkRecordLead.current;
const CHECK_RECORD_FLAG = "--check-record";

/**
 * The script put first on the translator's PATH under the agent's name. Its text never changes: what it runs comes
 * from the environment, quoted, so no path becomes shell source.
 */
const RECORDER_SHIM = `#!/bin/sh
if [ -n "$${RECORDER_LEAD_VARIABLE}" ]; then
  exec "$${RECORDER_SELF_VARIABLE}" "$${RECORDER_LEAD_VARIABLE}" ${CHECK_RECORD_FLAG} "$@"
fi
exec "$${RECORDER_SELF_VARIABLE}" ${CHECK_RECORD_FLAG} "$@"
`;

/** The run's own places. */
interface RunFolders {
  readonly bin: string;
  readonly work: string;
  readonly config: string;
  readonly wire: string;
}

/** This build's translator, with the arguments the harness and Desktop start it with (`launch`). */
function translatorArgvOf(self: SelfCommand, check: AgentCheck): readonly string[] {
  return [self.path, ...self.leadingArgs, ...check.launch];
}

function translatorEnvOf(
  env: Readonly<Record<string, string | undefined>>,
  input: {
    readonly folders: RunFolders;
    /** The run's own mark, inherited by everything started under the translator, by which the run finds it. */
    readonly runMark: string;
    readonly self: SelfCommand;
    readonly realAgent: string;
    readonly recordFileVariable: string;
    readonly realAgentVariable: string;
  },
): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && !SESSION_VARIABLES.test(name) && !isInSeatdNamespace(name)) {
      kept[name] = value;
    }
  }
  const path = [input.folders.bin, env.PATH].filter((part) => part !== undefined && part !== "").join(":");
  return {
    ...kept,
    [PATH_VARIABLE]: path,
    [CONFIG_FOLDER_VARIABLE]: input.folders.config,
    [CHECK_RUN_VARIABLE]: input.runMark,
    [RECORDER_SELF_VARIABLE]: input.self.path,
    [RECORDER_LEAD_VARIABLE]: input.self.leadingArgs.join(" "),
    [input.recordFileVariable]: input.folders.wire,
    [input.realAgentVariable]: input.realAgent,
  };
}

export type { RunFolders };
export { CHECK_RECORD_FLAG, CHECK_RUN_VARIABLE, RECORDER_SHIM, translatorArgvOf, translatorEnvOf };
