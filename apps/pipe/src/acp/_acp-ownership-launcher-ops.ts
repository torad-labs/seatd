import type { Violation } from "./_acp-ownership-accepted.ts";
import type { ModelOp } from "./_acp-ownership-model-ops.ts";
import { deskOf, type Run, skipped } from "./_acp-ownership-run.ts";
import { awaited, hasEnded } from "./_acp-ownership-waits.ts";

/*
 * What the host answers for the launcher, in a run of the ownership model (`_acp-ownership-model.ts`) whose sessions
 * watch it (`_acp-ownership-launcher.ts`). The launcher itself is a real process that never changes. The host is made
 * to say nothing readable of it for one read and then to answer for it again, or to answer for another process in
 * its place from then on. Only the second is a launcher that is gone: a session closed, or an agent ended, over one
 * read the host did not answer was ended by nobody who asked for it.
 */

/** How many reads of the host after the changed one show that the watch goes on, where the session stays open. */
const READS_AFTER = 3;

/** The agents of the run that live now, by the system's own word of the processes they said they are. */
async function livingAgents(run: Run): Promise<readonly number[]> {
  const living: number[] = [];
  for (const pid of await run.stage.agentPids()) {
    if (!(await hasEnded(run, pid))) {
      living.push(pid);
    }
  }
  return living;
}

async function launcherBecomes(run: Run, op: Extract<ModelOp, { kind: "launcher" }>): Promise<void> {
  const host = run.stage.launcherHost();
  const { desk } = deskOf(run);
  if (host === undefined || desk.isOver()) {
    skipped(run, "the launcher is not watched, or the session is over");
    return;
  }
  const before = await livingAgents(run);
  const isOver = (): boolean => desk.isOver();
  if (op.becomes === "unreadOnce") {
    host.unanswered = 1;
    await awaited(run, {
      what: "the host to be read for the launcher",
      has: () => host.unanswered === 0,
      cannot: isOver,
    });
  } else {
    host.isReplaced = true;
  }
  const from = host.reads;
  // The watch reads on while the session lives, and stops when it closes the session: one of the two comes.
  await awaited(run, {
    what: "the launcher's watch to go on, or its session to close",
    has: () => isOver() || host.reads >= from + READS_AFTER,
  });
  let ended = 0;
  for (const pid of before) {
    if (await hasEnded(run, pid)) {
      ended += 1;
    }
  }
  const isClosed = isOver();
  if (isClosed) {
    for (const connection of run.connections) {
      connection.isOpen = false;
    }
  }
  run.closures.push({ isReplaced: op.becomes === "replaced", isClosed, ended });
}

const RUNS_ON = "every other live process runs on and is sent no signal";

/** What the run's sessions and agents came to over a launcher that never changed and was not said to be another. */
function closedSince(run: Run): readonly Omit<Violation, "step" | "during">[] {
  const found: Omit<Violation, "step" | "during">[] = [];
  for (const closure of run.closures.splice(0)) {
    if (!closure.isReplaced && closure.isClosed) {
      found.push({
        invariant: RUNS_ON,
        subject: "a session was closed over one read of its launcher that was not answered",
      });
    }
    if (!closure.isReplaced && closure.ended > 0) {
      found.push({
        invariant: RUNS_ON,
        subject: "an agent was ended over one read of its launcher that was not answered",
      });
    }
  }
  return found;
}

export { closedSince, launcherBecomes };
