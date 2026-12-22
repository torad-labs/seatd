import { readClientConfig } from "@seatd/client/root-finder";
import { describeRootRefusal } from "@seatd/protocol/root-folder";
import type { Environment } from "@seatd/protocol/variable-names";
import { groupCpusIn } from "../../pipe/pipe-group-cpus.policy.ts";

/*
 * The command that starts a program on its group's CPUs (`pipe-group-cpus.policy.ts`): util-linux's `taskset`, which
 * sets its own CPUs and then becomes the program, so the pid is the program's. Nothing here keeps a program from
 * running: where its CPUs cannot be set it starts on all of them, as it would with none named, and one line says why.
 */

/** Why this host's `taskset` cannot start a program on `cpus`, asked of the host itself; undefined when it can. */
function refusalOf(taskset: string, cpus: string): string | undefined {
  const tried = Bun.spawnSync([taskset, "--cpu-list", cpus, taskset, "--version"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  if (tried.success) {
    return undefined;
  }
  return tried.stderr.toString().trim();
}

/** What starts a program of `group` on the CPUs named for it, or undefined where none are, or none can be set. */
async function groupCpusCommand(input: {
  readonly env: Environment;
  readonly group: string;
  readonly taskset: string | undefined;
  err(line: string): void;
}): Promise<readonly string[] | undefined> {
  const { env, group, taskset } = input;
  const say = (reason: string): undefined => {
    input.err(`seatd-pipe: the CPUs of group ${group} are not set: ${reason}`);
  };
  const read = await readClientConfig(env);
  if (!read.ok) {
    return say(describeRootRefusal(read.error));
  }
  if (read.value === undefined) {
    return undefined;
  }
  const cpus = groupCpusIn(read.value.config, group);
  if (!cpus.ok) {
    return say(`${read.value.path}: ${cpus.error}`);
  }
  if (cpus.value === undefined) {
    return undefined;
  }
  if (taskset === undefined) {
    return say("this host has no taskset");
  }
  const refusal = refusalOf(taskset, cpus.value);
  if (refusal !== undefined) {
    return say(refusal);
  }
  return [taskset, "--cpu-list", cpus.value];
}

export { groupCpusCommand };
