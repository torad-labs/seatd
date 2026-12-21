import type { PipeOptions } from "../pipe/pipe-options.policy.ts";
import { describeError } from "../pipe/pipe-relay-framing.policy.ts";
import type { PipeRunDeps } from "../pipe/pipe-run.types.ts";
import { openPipeStreamV2 } from "./pipe-stream-v2.service.ts";
import { withManagedActions } from "./pipe-stream-v2-actions.service.ts";

const USAGE_EXIT = 2;

async function launchWithStream(
  asked: PipeOptions,
  directory: string,
  deps: PipeRunDeps,
  launch: (asked: PipeOptions, deps: PipeRunDeps) => Promise<number>,
): Promise<number> {
  let stream: ReturnType<typeof openPipeStreamV2>;
  try {
    if (deps.pathLease === undefined) {
      throw new Error("host does not support an exclusive action writer");
    }
    stream = openPipeStreamV2({
      directory,
      signals: deps.signals,
      timer: deps.timer,
      cwd: deps.cwd,
      argv: [asked.command, ...asked.args],
      pathLease: deps.pathLease,
      ...(asked.name !== undefined && { seat: asked.name }),
      callerInput: deps.callerInput,
      parentPid: deps.launcher?.pid ?? null,
    });
  } catch (error) {
    deps.err(`seatd-pipe: --stream-v2 needs a new private absolute directory: ${describeError(error)}`);
    return USAGE_EXIT;
  }
  let code: number | undefined;
  try {
    code = await launch(asked, withManagedActions({ ...deps, start: stream.start }, stream.actions));
    return code;
  } finally {
    await stream.close(code);
  }
}

export { launchWithStream };
