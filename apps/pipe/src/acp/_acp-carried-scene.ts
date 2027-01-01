import { readLaunchRecordSync } from "../adapters/host-files/launch-witness-files.adapter.ts";

import { type ArrivalForm, launchIdentityOf } from "./acp-launch-identity.policy.ts";
import type { LaunchWitness } from "./acp-launch-witness.adapter.ts";

/*
 * What the tests of a launch's records read of its folder, and the system commands they run on it.
 */

/** The file a witness's shim recorded a call's launch in, and the start it recorded, with its form. */
function launchFileOf(
  witness: LaunchWitness,
  callId: string,
): { readonly path: string; readonly start: string; readonly form: ArrivalForm } {
  const record = readLaunchRecordSync(witness.dir, callId);
  if (record === undefined || record === "ambiguous") {
    throw new Error(`no one launch is recorded for ${callId}`);
  }
  const identity = launchIdentityOf(record.arrivals);
  if (identity.kind !== "one") {
    throw new Error(`the launch recorded for ${callId} names no one shell`);
  }
  const { start, form } = identity;
  return { path: `${witness.dir}/launches/${record.token}`, start, form };
}

/** Every file and folder under `dir`, by its path from there, sorted. */
async function namesUnder(dir: string): Promise<readonly string[]> {
  const names = await Array.fromAsync(new Bun.Glob("**").scan({ cwd: dir, dot: true, onlyFiles: false }));
  return names.toSorted();
}

/** Runs a system command to its end before anything else runs, as a test changes a mode or removes a file. */
function run(...argv: readonly string[]): void {
  const done = Bun.spawnSync([...argv], { stdout: "ignore", stderr: "pipe" });
  if (done.exitCode !== 0) {
    throw new Error(`${argv.join(" ")} failed: ${done.stderr.toString().trim()}`);
  }
}

export { launchFileOf, namesUnder, run };
