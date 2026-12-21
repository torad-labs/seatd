import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { CATALOG } from "../adapters-v2/claude-catalog.policy.ts";
import { hostSessionOf } from "../pipe/pipe-host-session.policy.ts";
import { openPipeObservation } from "../pipe/pipe-observation.adapter.ts";
import type { PipeOptions } from "../pipe/pipe-options.policy.ts";
import { describeError } from "../pipe/pipe-relay-framing.policy.ts";
import type { PipeRunDeps } from "../pipe/pipe-run.types.ts";
import { observeDesktop } from "./pipe-desktop-observer.service.ts";
import { catalogBody } from "./pipe-launch-profile.adapter.ts";
import { mirrorLegacy } from "./pipe-legacy-events.service.ts";
import { openPipeStreamV2 } from "./pipe-stream-v2.service.ts";
import { withManagedActions } from "./pipe-stream-v2-actions.service.ts";

const USAGE_EXIT = 2;

async function launchWithStream(
  asked: PipeOptions,
  directory: string,
  deps: PipeRunDeps,
  launch: (asked: PipeOptions, deps: PipeRunDeps) => Promise<number>,
): Promise<number> {
  const isDesktop = hostSessionOf(deps.env) !== undefined && deps.desktop !== undefined;
  let stream: ReturnType<typeof openPipeStreamV2>;
  try {
    if (deps.pathLease === undefined) {
      throw new Error("host does not support an exclusive action writer");
    }
    const parentSource = deps.env[SEATD_VARIABLE.pipeParentSource.current];
    stream = openPipeStreamV2({
      ...(asked.source !== undefined && { source: asked.source }),
      ...(parentSource !== undefined && { parentSource }),
      directory,
      ...(isDesktop && { catalog: catalogBody(CATALOG) }),
      signals: deps.signals,
      processes: deps.processes,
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
  let events: ReturnType<typeof openPipeObservation> | undefined;
  try {
    if (asked.events !== undefined) {
      events = openPipeObservation(asked.events, deps.signals, deps.timer, mirrorLegacy(stream));
    }
    let start = events?.start ?? stream.start;
    if (isDesktop) {
      start = observeDesktop(stream, start);
    }
    code = await launch(asked, withManagedActions({ ...deps, start }, stream.actions));
    return code;
  } finally {
    try {
      await events?.close(code);
    } finally {
      await stream.close(code);
    }
  }
}

export { launchWithStream };
