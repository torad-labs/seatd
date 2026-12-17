import { ownLaunched } from "./_acp-launch-witness-scene.ts";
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
  const child = Bun.spawn(argv, {
    env: {
      ...Bun.env,
      ...Object.fromEntries([
        ["PATH", `${witness.binDir}:${Bun.env.PATH ?? ""}`],
        ["ANTIGRAVITY_CONVERSATION_ID", CONVERSATION],
      ]),
    },
    detached: true,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  started.push(ownLaunched(child, true));
  return child;
}

export type { Launched };
export { startedUnder };
