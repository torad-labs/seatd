import type { Admitted } from "./pipe-admit.service.ts";
import { report } from "./pipe-exit-report.service.ts";
import { runUnseated } from "./pipe-local-run.service.ts";
import { exitCodeOf } from "./pipe-relayed-run.service.ts";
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
 * runs now without a seat, on input nothing has read. Any other end is the program's own, reached between two looks,
 * and is its exit, whatever its code: a program is never run twice on a guess. A launch with no wrapper never comes
 * here: its exit is the program's.
 */
async function endedBeforeScope(
  deps: PipeRunDeps,
  admitted: Admitted & { readonly argv: readonly string[]; readonly mark: StartMark | undefined },
  exit: ChildExit,
): Promise<number> {
  const { client, plan, argv, mark } = admitted;
  if (exit.code !== undefined && mark?.read() === "absent") {
    const reason = `${plan.argv[0] ?? "the containment's wrapper"} exited ${exit.code} before the program reached its scope`;
    await report(client, plan, { kind: "failed", reason });
    client.close();
    deps.err(`seatd-pipe: ${reason}; the program runs without a seat`);
    return await runUnseated(deps, argv);
  }
  await report(client, plan, { kind: "failed", reason: "the program ended before it was seen in its scope" });
  client.close();
  return exitCodeOf(deps, exit);
}

export type { MarkedLaunch };
export { endedBeforeScope, withStartMark };
