import type { DaemonRoot } from "./daemon-root.ts";
import type { UnfinishedSteps } from "./disposal-steps.ts";

/** What the end of a run needs of the root: the one force deadline, the disposal, and what it had not finished. */
type EndingRoot = Pick<DaemonRoot, "deadline" | "unfinished" | typeof Symbol.asyncDispose>;

function namesOf(names: readonly string[]): string {
  if (names.length === 0) {
    return "none";
  }
  return names.join(", ");
}

/** The one line that says where the disposal stood: the step it was in, and the steps it never reached. */
function standingOf(steps: UnfinishedSteps): string {
  return `in step: ${namesOf(steps.running)}; not reached: ${namesOf(steps.waiting)}`;
}

/**
 * Ends what the run left: disposes the root, and answers the code the process exits with. The daemon's one force
 * deadline covers it, so a step that never finishes cannot keep a stopped daemon alive: when the deadline passes
 * first, `say` is given the one line that names the steps. A deadline that had already passed when the run ended (the
 * drain did not settle in time) leaves the disposal no time. Either way the code is the one the run gave: a stop that
 * was asked for exits 0 whichever step ran long, which is what a service manager reads as stopped as asked (launchd
 * starts a job again after any other code, and systemd shows it failed).
 */
async function finishDaemon(
  root: EndingRoot,
  exitCode: number,
  say: (line: string) => void,
): Promise<number> {
  if (root.deadline.isPassed()) {
    const standing = standingOf(root.unfinished());
    say(
      `seatd: the shutdown deadline had passed before the run ended, so the disposal is not waited for (${standing})`,
    );
    return exitCode;
  }
  const disposed = root[Symbol.asyncDispose]().then((): "disposed" => "disposed");
  const passed = root.deadline.passed.then((): "passed" => "passed");
  if ((await Promise.race([disposed, passed])) === "disposed") {
    return exitCode;
  }
  say(`seatd: the shutdown deadline passed before the disposal finished (${standingOf(root.unfinished())})`);
  return exitCode;
}

export type { EndingRoot };
export { finishDaemon };
