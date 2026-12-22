import { readClientConfig } from "@seatd/client/root-finder";
import { describeRootRefusal } from "@seatd/protocol/root-folder";
import type { Environment } from "@seatd/protocol/variable-names";
import { groupCpusIn } from "../../pipe/pipe-group-cpus.policy.ts";

/*
 * The command that starts a program on its group's CPUs (`pipe-group-cpus.policy.ts`): util-linux's `taskset`, which
 * sets its own CPUs and then becomes the program, so the pid is the program's. CPUs that cannot be set never keep a
 * program from running: it starts as it would with none named, and one line says why. The seat is admitted by then, so
 * nothing here throws.
 */

/** How long `taskset` has to say whether it can set the CPUs, far more than it takes on a busy host. */
const TRY_MS = 2000;

/**
 * Why this host's `taskset` cannot start a program on `cpus`, by trying it on one that only prints its version;
 * undefined when it can. It is tried where the launcher runs: a scope that its host's owner holds to other CPUs than
 * the launcher's (`AllowedCPUs=`) may still refuse them.
 */
function refusalOf(taskset: string, cpus: string): string | undefined {
  try {
    const tried = Bun.spawnSync([taskset, "--cpu-list", cpus, taskset, "--version"], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
      timeout: TRY_MS,
    });
    if (tried.success) {
      return undefined;
    }
    if (tried.exitedDueToTimeout === true) {
      return `${taskset} did not end within ${TRY_MS} ms`;
    }
    return tried.stderr.toString().trim();
  } catch (error: unknown) {
    return `${taskset} could not be run: ${String(error)}`;
  }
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
