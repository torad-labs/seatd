import { type LaunchWitness, recordedLaunchOf } from "./acp-launch-witness.adapter.ts";

/*
 * What a connection's witness says a Desktop name is: the pid of the one shell it was bound to, read from the record
 * and never signalled. Tests that must not touch a process compare it with the pid of the child they started.
 */

/** The pid the witness bound `name` to; none while it is unbound, doubtful or unknown. */
function attributedPid(witness: LaunchWitness, name: string): number | undefined {
  const identity = recordedLaunchOf(witness.dir, name)?.identity;
  if (identity?.kind === "one") {
    return identity.pid;
  }
  return undefined;
}

export { attributedPid };
