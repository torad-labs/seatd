import { readCallBindingSync } from "../adapters/host-files/launch-call-binding-files.adapter.ts";
import {
  readLaunchBindingSync,
  readLaunchCallSync,
  readLaunchTokenSync,
} from "../adapters/host-files/launch-witness-files.adapter.ts";
import { describeError } from "./acp-error.policy.ts";
import type { LaunchWitness } from "./acp-launch-witness.adapter.ts";
import { launchNameOfTask } from "./acp-launch-witness.policy.ts";
import type { LaunchBindings, NamedLaunch, NamedPart } from "./acp-task-lifecycle.types.ts";

/*
 * Reads, for the turn drawer, what one connection's own launch witness recorded when `agy` asked its hook about a
 * command (`acp-launch-witness.adapter.ts`): the call a task name was announced with, and the token of the launch a
 * name was announced with. Only that connection's folder is read, and nothing is signalled or changed here.
 *
 * Each answer is one of three. What was recorded; nothing, when it is verified that nothing was recorded under the
 * name; or `unreadable`, when what is there could not be read. A record that is not read is never answered as none:
 * the launch it may name is then somebody's that nothing here can tell, and no invocation is bound to it by another
 * name while that is so (`acp-launch-owner.policy.ts`).
 */

function launchBindingsOf(
  witness: Pick<LaunchWitness, "dir" | "noteRow" | "noteRowEnded" | "refuseLaunch">,
  log: (line: string) => void,
): LaunchBindings {
  const witnessDir = witness.dir;
  let hasFailed = false;
  /** What the folder records under a name `agy` gave; nothing for a name that is none; `unreadable` for a record not read. */
  const read = <Found>(
    given: string,
    readSync: (dir: string, name: string) => Found,
  ): Found | "unreadable" | undefined => {
    const name = launchNameOfTask(given);
    if (name === undefined) {
      return undefined;
    }
    try {
      return readSync(witnessDir, name);
    } catch (error: unknown) {
      if (!(error instanceof Error)) {
        throw error;
      }
      if (!hasFailed) {
        hasFailed = true;
        log(`seatd-pipe: a launch binding could not be read (${describeError(error)})`);
      }
      return "unreadable";
    }
  };
  return {
    noteRow: witness.noteRow,
    noteRowEnded: witness.noteRowEnded,
    refuseLaunch: witness.refuseLaunch,
    callOf: (taskName: string): NamedPart => read(taskName, readLaunchCallSync),
    tokenOf: (name: string): NamedPart => read(name, readLaunchTokenSync),
    bindingOf: (name: string): NamedLaunch => read(name, readLaunchBindingSync),
    callBindingOf: (callId: string): NamedLaunch => read(callId, readCallBindingSync),
  };
}

export { launchBindingsOf };
