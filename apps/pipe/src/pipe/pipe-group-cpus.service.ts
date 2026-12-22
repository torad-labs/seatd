import type { PipeSpawnResult } from "@seatd/protocol/verb-pipe-seat-results";
import type { AdmitInput } from "./pipe-admit.service.ts";
import { wrapperOf } from "./pipe-model-launch.policy.ts";
import type { PipeRunDeps } from "./pipe-run.types.ts";

/**
 * The plan of a seat in a group, with the command that sets the group's CPUs (`pipe-group-cpus.policy.ts`) last in its
 * wrapper. There it runs inside the containment and then becomes the program, and a program that replaces this one at
 * a model switch starts through it too. A plan with no wrapper has no caps for the CPUs to match, and is left as it is.
 */
async function withGroupCpus(
  deps: Pick<PipeRunDeps, "groupCpusCommand">,
  input: AdmitInput,
  plan: PipeSpawnResult,
): Promise<PipeSpawnResult> {
  const { options, executable } = input;
  const wrapper = wrapperOf(plan, executable, options.args);
  if (options.group === undefined || wrapper.length === 0) {
    return plan;
  }
  const command = await deps.groupCpusCommand?.(options.group);
  if (command === undefined) {
    return plan;
  }
  return { ...plan, argv: [...wrapper, ...command, ...plan.argv.slice(wrapper.length)] };
}

export { withGroupCpus };
