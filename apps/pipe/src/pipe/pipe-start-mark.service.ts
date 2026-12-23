import type { SeatdClient } from "@seatd/client/seatd-client";
import { report } from "./pipe-exit-report.service.ts";
import { runLocal } from "./pipe-local-run.service.ts";
import {
  attachRelayedProgram,
  endWithoutSeat,
  exitCodeOf,
  type RelayedInput,
} from "./pipe-relayed-run.service.ts";
import type { ChildExit, PipeRunDeps, StartMark } from "./pipe-run.types.ts";
import { markedArgvOf } from "./pipe-start-mark.policy.ts";

/*
 * A launch with a start mark in it (`pipe-start-mark.policy.ts`), and what its end means when it came before the
 * launcher saw the program in its containment.
 */

/** The argv that starts a planned launch, and the start mark in it, where there is one. */
interface MarkedLaunch {
  readonly launched: readonly string[];
  readonly mark: StartMark | undefined;
}

/**
 * Runs `body` with the planned launch and a start mark in it, which it clears after; or with the launch as it was
 * planned, where it has no wrapper or no mark can be made.
 */
async function withStartMark(
  deps: PipeRunDeps,
  launch: { readonly planned: readonly string[]; readonly wrapper: readonly string[] },
  body: (marked: MarkedLaunch) => Promise<number>,
): Promise<number> {
  const { planned, wrapper } = launch;
  let mark: StartMark | undefined;
  if (wrapper.length > 0) {
    mark = deps.startMark?.();
  }
  if (mark === undefined) {
    return await body({ launched: planned, mark });
  }
  try {
    const launched = markedArgvOf(planned, { wrapper, mark: mark.argv });
    if (launched === undefined) {
      return await body({ launched: planned, mark: undefined });
    }
    return await body({ launched, mark });
  } finally {
    mark.clear();
  }
}

/**
 * The end, before it was seen in its containment, of a program started through a wrapper. Only a mark that is proven
 * absent (`pipe-start-mark.policy.ts`) says the wrapper never made the containment, so the program has not run: it
 * runs now without a seat, on input nothing has read, unless the launcher was told to stop. Any other end is the
 * program's own, reached between two looks, and is its exit, whatever its code: a program is never run twice on a
 * guess. What it wrote is its caller's too, and is still to be carried where the launcher relays it. A launch with no
 * wrapper never comes here: its exit is the program's.
 */
async function endedBeforeScope(
  deps: PipeRunDeps,
  ended: RelayedInput & {
    readonly client: SeatdClient;
    readonly mark: StartMark | undefined;
    /** Takes the launcher's stops back from what has ended, and answers with the last it was handed, if any. */
    takeStops(): string | undefined;
  },
  exit: ChildExit,
): Promise<number> {
  const { client, plan, child, mark } = ended;
  if (exit.code !== undefined && mark?.read() === "absent") {
    const stop = ended.takeStops();
    child.abandonOutput?.();
    const reason = `${plan.argv[0] ?? "the containment's wrapper"} exited ${exit.code} before the program reached its scope`;
    await report(client, plan, { kind: "failed", reason });
    client.close();
    if (stop !== undefined) {
      return exitCodeOf(deps, { code: undefined, signal: stop });
    }
    deps.err(`seatd-pipe: ${reason}; the program runs without a seat`);
    return await runLocal(deps, ended);
  }
  let code = exitCodeOf(deps, exit);
  if (child.output !== undefined) {
    code = await endWithoutSeat(attachRelayedProgram(deps, { ...ended, client: undefined }));
  }
  await report(client, plan, { kind: "failed", reason: "the program ended before it was seen in its scope" });
  client.close();
  return code;
}

export type { MarkedLaunch };
export { endedBeforeScope, withStartMark };
