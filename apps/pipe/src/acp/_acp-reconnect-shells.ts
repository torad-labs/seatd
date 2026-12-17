import { startShell } from "./_acp-owned-groups.ts";
import type { End } from "./_acp-owned-processes.ts";
import { CONVERSATION } from "./_acp-reconnect-scene.ts";
import type { LaunchWitness } from "./acp-launch-witness.adapter.ts";

/*
 * The commands of the connection-replacement cases (`_acp-reconnect-scene.ts`): real shells, started as an `agy` of
 * one connection's witness starts them, and owned by the test from the tick that made them.
 */

type Launched = Bun.Subprocess<"ignore", "pipe", "pipe">;

/** A command as an `agy` of `witness` starts it: `bash -c` on that connection's PATH, leading its own group. */
function startedUnder(
  witness: LaunchWitness,
  started: End[],
  shell: { readonly command: string; readonly loadedShim?: string | undefined },
): Launched {
  let argv = ["bash", "-c", shell.command];
  if (shell.loadedShim !== undefined) {
    // The shell has loaded its original shim, even though its old connection's directory is gone.
    argv = ["/bin/sh", "-c", shell.loadedShim, "bash", "-c", shell.command];
  }
  return startShell(started, argv, {
    env: {
      ...Bun.env,
      ...Object.fromEntries([
        ["PATH", `${witness.binDir}:${Bun.env.PATH ?? ""}`],
        ["ANTIGRAVITY_CONVERSATION_ID", CONVERSATION],
      ]),
    },
  });
}

export type { Launched };
export { startedUnder };
