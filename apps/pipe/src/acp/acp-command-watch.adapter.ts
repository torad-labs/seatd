import { EXACT_STOP_OBSERVE_MS } from "@seatd/host/exact-stop";
import type { ProcessFacts } from "@seatd/host/process-facts.port";
import type { FolderOrigin } from "./acp-carried-records.policy.ts";
import { type GroupState, groupStateOf, isMemberSeenRunning } from "./acp-command-group.adapter.ts";
import type { RecordScope } from "./acp-command-stop.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import type { ArrivalForm } from "./acp-launch-identity.policy.ts";
import type { CommandStopResult, CommandStopTarget } from "./acp-session-deps.types.ts";

/*
 * The watches of one connection's command stops (`acp-command-stop.adapter.ts`): one for each launch whose group's
 * end is waited for, kept under the launch's invocation token, and what a stop answers from one. A watch signals
 * nothing and says a group has ended only when that was seen.
 */

/** The first wait between two looks at a signalled group, doubled after each look up to the longest. */
const FIRST_LOOK_MS = 5;
const LONGEST_LOOK_MS = 2000;

interface StopPlace {
  /** The launch witness's folder; none when launches are not witnessed. */
  readonly witnessDir: string | undefined;
  /**
   * The host's process reads, asked for when a stop needs them; none on a platform seatd does not run on. Where they
   * are none, or cannot be made, no launch is verified and none is signalled.
   */
  facts(): ProcessFacts | undefined;
  /**
   * The pid space and the boot the folder's launches were recorded in, as the folder has said since it was made, and
   * those of the host a stop is asked on. A stop verifies a launch only where both are known and the same
   * (`originScopeOf`): with either missing, no launch is verified and none is signalled.
   */
  readonly origin: FolderOrigin;
  readonly host: FolderOrigin;
  /** The form this host writes its own starts in; the platform's unless given. */
  readonly ownForm?: ArrivalForm | undefined;
  /**
   * How long a stop waits to see its group end before it answers `pending`, or, having signalled nothing, before it
   * answers that nothing could be verified; the exact stop's wait unless given.
   */
  readonly observeMs?: number | undefined;
  /** Where a stop says why it could say nothing, by task id and pid alone. */
  log?(line: string): void;
}

/** A launch whose end is watched: what the watch settles with, and whether a stop has signalled the launch. */
interface Watch {
  readonly ended: Promise<boolean>;
  isSignalled: boolean;
}

/** The stops of one connection: the launches whose end is still watched, by their invocation token. */
interface Stops {
  readonly place: StopPlace;
  readonly ownForm: ArrivalForm | undefined;
  /** How the host stands to the one the folder's launches were recorded on. */
  readonly scope: RecordScope;
  readonly watched: Map<string, Watch>;
  isClosed: boolean;
}

/** A group and the task it is read for, as a stop's log names them. */
interface GroupOf {
  readonly pgid: number;
  readonly taskId: string;
}

/** A launch's group as its one watch is kept: under the launch's invocation token. */
interface LaunchGroup extends CommandStopTarget {
  readonly pgid: number;
  readonly token: string;
}

/** The host's process reads, or nothing, said once to the log, where there are none to verify a launch by. */
function processReadsOf(place: StopPlace, taskId: string): ProcessFacts | undefined {
  let why = "this platform has no process reads";
  try {
    const facts = place.facts();
    if (facts !== undefined) {
      return facts;
    }
  } catch (error: unknown) {
    why = describeError(error);
  }
  place.log?.(
    `seatd-pipe: stop_task ${taskId}: nothing was signalled; its launch cannot be verified (${why})`,
  );
  return undefined;
}

/**
 * Watches a group until the system has it no longer (`true`) or the connection closes (`false`). Its end is only ever
 * said on the system's own word that the group is gone (`acp-command-group.adapter.ts`): a group whose processes have
 * all exited and are not yet reaped is watched on until they are. The wait between two looks does not keep the
 * process from exiting.
 */
function groupEnded(stops: Stops, pgid: number): Promise<boolean> {
  const seen = Promise.withResolvers<boolean>();
  const look = (wait: number): void => {
    if (stops.isClosed) {
      seen.resolve(false);
      return;
    }
    groupStateOf(pgid).then((state: GroupState): void => {
      if (state === "gone") {
        seen.resolve(true);
        return;
      }
      setTimeout(look, wait, Math.min(wait * 2, LONGEST_LOOK_MS)).unref();
    }, seen.reject);
  };
  look(FIRST_LOOK_MS);
  return seen.promise;
}

/** The one watch of a launch's group, begun when none runs yet and kept under the launch's token until it settles. */
function watch(stops: Stops, group: LaunchGroup): Watch {
  const { token } = group;
  const running = stops.watched.get(token);
  if (running !== undefined) {
    return running;
  }
  const ended = groupEnded(stops, group.pgid)
    .catch((error: unknown): boolean => {
      stops.place.log?.(
        `seatd-pipe: stop_task ${group.taskId}: its end could not be watched (${describeError(error)})`,
      );
      return false;
    })
    .finally((): void => {
      stops.watched.delete(token);
    });
  const begun: Watch = { ended, isSignalled: false };
  stops.watched.set(token, begun);
  return begun;
}

/**
 * Whether the system has the group no longer, looked for until a stop's wait runs out, the connection closes or the
 * stop has its answer from elsewhere (`answered`). The looks end with whichever comes first: none is left waiting
 * once this has answered.
 */
function goneWithinWait(stops: Stops, pgid: number, answered?: AbortSignal): Promise<boolean> {
  const seen = Promise.withResolvers<boolean>();
  let next: ReturnType<typeof setTimeout> | undefined;
  answered?.addEventListener("abort", (): void => {
    clearTimeout(next);
    seen.resolve(false);
  });
  const look = (wait: number, left: number): void => {
    groupStateOf(pgid).then((state: GroupState): void => {
      if (state === "gone") {
        seen.resolve(true);
        return;
      }
      if (left <= 0 || stops.isClosed || answered?.aborted === true) {
        seen.resolve(false);
        return;
      }
      const pause = Math.min(wait, left);
      next = setTimeout(look, pause, Math.min(wait * 2, LONGEST_LOOK_MS), left - pause);
    }, seen.reject);
  };
  look(FIRST_LOOK_MS, stops.place.observeMs ?? EXACT_STOP_OBSERVE_MS);
  return seen.promise;
}

/**
 * Whether a stop saw its group end while it waited: by the launch's one watch, or by the stop's own looks, which
 * begin when the stop does and end with a look as its wait runs out. The watch may have been begun long before, when
 * the row was drawn, and by then looks only as often as its longest wait allows, which a stop's wait may not contain:
 * an end inside the wait is seen inside it only by looks of the stop's own. Whichever answers first ends the stop's
 * own looks; the watch goes on, as it was begun to.
 */
async function isSeenWithinWait(stops: Stops, group: GroupOf, ended: Promise<boolean>): Promise<boolean> {
  const answered = new AbortController();
  // A look that fails ends this wait unseen, as a watch that fails does, and says why.
  const looked = goneWithinWait(stops, group.pgid, answered.signal).catch((error: unknown): boolean => {
    stops.place.log?.(
      `seatd-pipe: stop_task ${group.taskId}: its end could not be looked for (${describeError(error)})`,
    );
    return false;
  });
  try {
    return (await Promise.race([ended, looked])) === true;
  } finally {
    answered.abort();
  }
}

/**
 * Whether a group no signal was delivered to is over. A group in which a process is seen running is answered for at
 * once: it is not. One in which none is seen may be one whose processes have all exited and are not yet reaped, as a
 * command's is in the moment it ends by itself: the system is given the stop's wait to reap it, and only its own
 * word that the group is gone says so.
 */
async function isOverUnsignalled(stops: Stops, group: GroupOf): Promise<boolean> {
  if ((await groupStateOf(group.pgid)) === "gone") {
    return true;
  }
  const facts = processReadsOf(stops.place, group.taskId);
  if (facts !== undefined && isMemberSeenRunning(facts, group.pgid)) {
    return false;
  }
  return await goneWithinWait(stops, group.pgid);
}

/** The answer for a group no signal was delivered to: not running once the system has it no longer, else nothing verified. */
async function unsignalledAnswer(
  stops: Stops,
  group: GroupOf & { readonly why: string },
): Promise<CommandStopResult> {
  if (await isOverUnsignalled(stops, group)) {
    return { outcome: "none" };
  }
  stops.place.log?.(
    `seatd-pipe: stop_task ${group.taskId}: nothing was signalled; ${group.why} (the system still has group ${group.pgid})`,
  );
  return { outcome: "unverified" };
}

/**
 * The answer of a stop whose launch has been signalled: it joins the launch's one watch, and looks for the end itself
 * as well while it waits (`isSeenWithinWait`). Unseen when the wait is over, it is `pending` on the watch. `isEarlier`
 * when the signal was an earlier stop's, and this one sent none.
 */
async function joinedAnswer(
  stops: Stops,
  group: LaunchGroup,
  { isEarlier }: { readonly isEarlier: boolean },
): Promise<CommandStopResult> {
  const signalled = watch(stops, group);
  signalled.isSignalled = true;
  group.noteDelivered?.();
  if (await isSeenWithinWait(stops, group, signalled.ended)) {
    return { outcome: "stopped" };
  }
  return { outcome: "pending", ended: signalled.ended, isEarlier };
}

/**
 * The answer of a stop whose launch an earlier stop may have signalled: nothing says whether that signal was sent.
 * It is not sent again, and it is not claimed: the launch is watched as one nobody is known to have signalled. Seen
 * gone within the wait, the command is no longer running, by whose doing nothing says; else it is `uncertain`.
 */
async function uncertainAnswer(stops: Stops, group: LaunchGroup): Promise<CommandStopResult> {
  const { ended } = watch(stops, group);
  if (await isSeenWithinWait(stops, group, ended)) {
    return { outcome: "none" };
  }
  return { outcome: "uncertain", ended };
}

export type { LaunchGroup, StopPlace, Stops };
export {
  FIRST_LOOK_MS,
  joinedAnswer,
  LONGEST_LOOK_MS,
  processReadsOf,
  uncertainAnswer,
  unsignalledAnswer,
  watch,
};
