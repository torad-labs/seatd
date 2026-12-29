import type { SelfCommand } from "@seatd/pipe-plan/local-plan";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import type { AgentCheck } from "./check-data.types.ts";
import { type CheckEnv, variableOf, variablesOf } from "./check-env.policy.ts";

/*
 * How a check run starts the translator: as Desktop starts it for a session on the agent, from this build, with the
 * agent check's launch arguments, in a folder of the run's own. The environment is the run's (`check-env.policy.ts`),
 * which keeps what the agent needs (its login lives in the person's home) and holds nothing that ties the run to a
 * session or seat that is running. Claude's config folder is the run's, so no hook, setting or session record of the
 * person's is read or written.
 */

const PATH_VARIABLE = "PATH";
const CONFIG_FOLDER_VARIABLE = "CLAUDE_CONFIG_DIR";
/** Set on the check's own translator, so its start never asks for a check of its own. */
const CHECK_RUN_VARIABLE: string = SEATD_VARIABLE.agentCheckRun.current;
const RECORDER_SELF_VARIABLE: string = SEATD_VARIABLE.checkRecordSelf.current;
const RECORDER_LEAD_VARIABLE: string = SEATD_VARIABLE.checkRecordLead.current;
const RECORD_FILE_VARIABLE: string = SEATD_VARIABLE.checkRecordWire.current;
const REAL_AGENT_VARIABLE: string = SEATD_VARIABLE.checkRecordAgent.current;
/** The file the translator keeps its interaction witness in (`acp-interaction-witness.adapter.ts`). */
const WITNESS_VARIABLE: string = SEATD_VARIABLE.checkInteractionWitness.current;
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

interface RunFolders {
  readonly bin: string;
  readonly work: string;
  readonly config: string;
  readonly wire: string;
  readonly witness: string;
}

/** This build's translator, with the arguments the harness and Desktop start it with (`launch`). */
function translatorArgvOf(self: SelfCommand, check: AgentCheck): readonly string[] {
  return [self.path, ...self.leadingArgs, ...check.launch];
}

function translatorEnvOf(
  env: CheckEnv,
  input: {
    readonly folders: RunFolders;
    /** The run's own mark, inherited by everything started under the translator, by which the run finds it. */
    readonly runMark: string;
    readonly self: SelfCommand;
    readonly realAgent: string;
  },
): Record<string, string> {
  const path = [input.folders.bin, variableOf(env, PATH_VARIABLE)]
    .filter((part) => part !== undefined && part !== "")
    .join(":");
  return {
    ...variablesOf(env),
    [PATH_VARIABLE]: path,
    [CONFIG_FOLDER_VARIABLE]: input.folders.config,
    [CHECK_RUN_VARIABLE]: input.runMark,
    [RECORDER_SELF_VARIABLE]: input.self.path,
    [RECORDER_LEAD_VARIABLE]: input.self.leadingArgs.join(" "),
    [RECORD_FILE_VARIABLE]: input.folders.wire,
    [REAL_AGENT_VARIABLE]: input.realAgent,
    [WITNESS_VARIABLE]: input.folders.witness,
  };
}

export type { RunFolders };
export { CHECK_RECORD_FLAG, CHECK_RUN_VARIABLE, RECORDER_SHIM, translatorArgvOf, translatorEnvOf };
