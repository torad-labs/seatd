import { EXACT_STOP_OBSERVE_MS } from "@seatd/host/exact-stop";
import type { ProcessFacts } from "@seatd/host/process-facts.port";
import { readLaunchRecordSync } from "../adapters/host-files/launch-witness-files.adapter.ts";
import { type GroupState, groupStateOf } from "./acp-command-group.adapter.ts";
import { witnessedGroupOf } from "./acp-command-stop.policy.ts";
import { noteSignalled, wasSignalled } from "./acp-command-stop-markers.adapter.ts";
import { describeError, errorCode } from "./acp-error.policy.ts";
import { launchIdentityOf } from "./acp-launch-identity.policy.ts";
import { launchNameOfTask } from "./acp-launch-witness.policy.ts";
import type { CommandStopResult, CommandStopTarget, ConnectionLaunches } from "./acp-session-deps.types.ts";

/*
 * Stops a command `agy` runs, for a Desktop `stop_task`. Only the launch the connection's own witness recorded
 * (`acp-launch-witness.adapter.ts`) is ever signalled, and only as the process group its witnessed shell still leads:
 * the recorded pid, in the life the record names by its start. Nothing is matched by command line, parentage, age or a
 * bare pid, so no other session's command and no process the number went to since can be the one touched. The read
 * that verifies the shell and the signal are made in one turn, with nothing awaited between them.
 *
 * A signal is a request. The stop is answered as `stopped` only once every process of the group has been seen to have
 * ended; a group that outlives the wait is answered as `pending`, and is watched until it ends or its connection
 * closes. A launch already signalled is never signalled again: a second stop waits on the same watch. Only SIGTERM is
 * sent; a command that ignores it keeps running, and is said to.
 *
 * The same watch can be begun with no signal at all (`watchCommand`), for a command whose turn was interrupted from
 * under it: it says when the launch's group is seen gone, and a stop of that launch afterwards still signals it once.
 *
 * A group whose shell has exited is named by a number alone (`acp-command-stop.policy.ts`). With no process left in it
 * the command is no longer running; with any left, whose they are cannot be verified, and nothing is signalled. What
 * runs in a group is read in `acp-command-group.adapter.ts`.
 */

const RECORD_READ_REFUSED = new Set(["ENOENT", "ESRCH", "EACCES", "EPERM", "ENOTDIR"]);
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
  /** How long a stop waits to see its group end before it answers `pending`; the exact stop's wait unless given. */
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
  readonly watched: Map<string, Watch>;
  isClosed: boolean;
}

interface RecordedLaunch {
  readonly token: string;
  readonly pid: number;
  readonly start: string;
  readonly names: readonly string[];
}

/** The launch the connection witnessed, or the refusal reading its record produced. */
function recordedLaunchOf(place: StopPlace, target: CommandStopTarget): CommandStopResult | RecordedLaunch {
  const name = launchNameOfTask(target.taskId);
  if (name === undefined || place.witnessDir === undefined) {
    return { outcome: "unidentified" };
  }
  let record: ReturnType<typeof readLaunchRecordSync>;
  try {
    record = readLaunchRecordSync(place.witnessDir, name);
  } catch (error: unknown) {
    const code = errorCode(error);
    if (code !== undefined && RECORD_READ_REFUSED.has(code)) {
      place.log?.(`seatd-pipe: stop_task ${target.taskId}: its launch record could not be read (${code})`);
      return { outcome: "unidentified" };
    }
    throw error;
  }
  if (record === undefined) {
    return { outcome: "unidentified" };
  }
  if (record === "ambiguous") {
    return { outcome: "ambiguous" };
  }
  const identity = launchIdentityOf(record.arrivals);
  if (identity.kind !== "one") {
    return { outcome: identity.kind };
  }
  return { token: record.token, pid: identity.pid, start: identity.start, names: record.names };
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
 * Watches a signalled group until no process of it runs (`true`) or the connection closes (`false`). A look that
 * could not read the table is no look: the watch goes on, since an exit is only ever said when it was seen. The wait
 * between two looks does not keep the process from exiting.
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

/** What a stop answers for a signalled launch: `stopped` when its end is seen within the wait, else `pending`. */
async function answerOf(
  stops: Stops,
  ended: Promise<boolean>,
  knownAs: readonly string[],
): Promise<CommandStopResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waited = new Promise<"waited">((resolve: (value: "waited") => void): void => {
    timer = setTimeout(resolve, stops.place.observeMs ?? EXACT_STOP_OBSERVE_MS, "waited");
  });
  const seen = await Promise.race([ended, waited]);
  clearTimeout(timer);
  if (seen === true) {
    return { outcome: "stopped", knownAs };
  }
  return { outcome: "pending", knownAs, ended };
}

/** The one watch of a launch's group, begun when none runs yet and kept under the launch's token until it settles. */
function watch(stops: Stops, launch: RecordedLaunch, pgid: number, taskId: string): Watch {
  const running = stops.watched.get(launch.token);
  if (running !== undefined) {
    return running;
  }
  const ended = groupEnded(stops, pgid)
    .catch((error: unknown): boolean => {
      stops.place.log?.(
        `seatd-pipe: stop_task ${taskId}: its end could not be watched (${describeError(error)})`,
      );
      return false;
    })
    .finally((): void => {
      stops.watched.delete(launch.token);
    });
  const begun: Watch = { ended, isSignalled: false };
  stops.watched.set(launch.token, begun);
  return begun;
}

/** The answer for a group no signal was delivered to: not running when none of it runs, else nothing verified. */
async function unsignalledAnswer(
  stops: Stops,
  group: { readonly pgid: number; readonly taskId: string; readonly why: string },
): Promise<CommandStopResult> {
  const state = await groupStateOf(group.pgid);
  if (state === "gone") {
    return { outcome: "none" };
  }
  stops.place.log?.(
    `seatd-pipe: stop_task ${group.taskId}: nothing was signalled; ${group.why} (group ${group.pgid} is ${state})`,
  );
  return { outcome: "unverified" };
}

/** The answer of a stop whose launch has been signalled: it joins the launch's one watch. */
async function joinedAnswer(
  stops: Stops,
  launch: RecordedLaunch,
  group: { readonly pgid: number; readonly taskId: string },
): Promise<CommandStopResult> {
  const signalled = watch(stops, launch, group.pgid, group.taskId);
  signalled.isSignalled = true;
  return await answerOf(stops, signalled.ended, launch.names);
}

/** What stopping a command did: its witnessed group signalled once and watched, or why nothing was signalled. */
async function stopCommandUnder(stops: Stops, target: CommandStopTarget): Promise<CommandStopResult> {
  const { place } = stops;
  const launch = recordedLaunchOf(place, target);
  if ("outcome" in launch) {
    return launch;
  }
  const watched = stops.watched.get(launch.token);
  if (watched?.isSignalled === true) {
    return await answerOf(stops, watched.ended, launch.names);
  }
  const facts = processReadsOf(place, target.taskId);
  if (facts === undefined) {
    return { outcome: "unverified" };
  }
  // From this read to the signal nothing is awaited: the process read is the process signalled.
  const group = witnessedGroupOf(
    launch,
    { identity: facts.identity(launch.pid), fact: facts.fact(launch.pid) },
    facts.startAs,
  );
  if (group.kind === "gone") {
    return { outcome: "none" };
  }
  if (group.kind === "unverified") {
    place.log?.(`seatd-pipe: stop_task ${target.taskId}: nothing was signalled; ${group.reason}`);
    return { outcome: "unverified" };
  }
  if (group.kind === "leaderless") {
    return await unsignalledAnswer(stops, {
      pgid: group.pgid,
      taskId: target.taskId,
      why: "the witnessed shell has exited, and what remains of its group cannot be verified as this launch's",
    });
  }
  if (wasSignalled(place, launch.token)) {
    // An earlier connection's stop signalled this launch, perhaps in another translator: this one only watches.
    return await joinedAnswer(stops, launch, { pgid: group.pgid, taskId: target.taskId });
  }
  try {
    process.kill(-group.pgid, "SIGTERM");
  } catch (error: unknown) {
    const code = errorCode(error);
    if (code === "ESRCH") {
      return { outcome: "none" };
    }
    if (code !== "EPERM") {
      throw error;
    }
    // A group of processes that have all exited refuses the signal on macOS; so does one this user may not signal.
    return await unsignalledAnswer(stops, {
      pgid: group.pgid,
      taskId: target.taskId,
      why: "the system refused the signal",
    });
  }
  noteSignalled(place, launch.token);
  // A watch begun for an interrupt is this stop's too: the launch is signalled once, and watched once.
  return await joinedAnswer(stops, launch, { pgid: group.pgid, taskId: target.taskId });
}

/**
 * Watches a witnessed launch and signals nothing: `true` once no process of its group runs, `false` when the
 * connection closes first. Nothing when the launch cannot be verified as this connection's, so that nothing can be
 * seen of it. A group whose shell has exited is watched too: that none of it runs is all a stop reads of it either.
 */
function watchCommandUnder(stops: Stops, target: CommandStopTarget): Promise<boolean> | undefined {
  const launch = recordedLaunchOf(stops.place, target);
  if ("outcome" in launch) {
    return undefined;
  }
  const watched = stops.watched.get(launch.token);
  if (watched !== undefined) {
    return watched.ended;
  }
  const facts = processReadsOf(stops.place, target.taskId);
  if (facts === undefined) {
    return undefined;
  }
  const group = witnessedGroupOf(
    launch,
    { identity: facts.identity(launch.pid), fact: facts.fact(launch.pid) },
    facts.startAs,
  );
  if (group.kind === "gone") {
    return Promise.resolve(true);
  }
  if (group.kind === "unverified") {
    return undefined;
  }
  return watch(stops, launch, group.pgid, target.taskId).ended;
}

/** A connection's command stops, and the end of its watches when the connection ends. */
interface WitnessLaunches extends ConnectionLaunches {
  /** Ends every watch; a stop still `pending` settles with nothing seen. */
  close(): void;
}

/** The refusal a connection with no witness answers with: no launch of its is ever signalled. */
const unwitnessedCommandStops: WitnessLaunches = {
  stopCommand: () => Promise.resolve({ outcome: "unidentified" }),
  close: (): void => undefined,
};

/** Command stops through the witness of one connection, and only it. */
function witnessLaunchesOf(place: StopPlace): WitnessLaunches {
  const stops: Stops = { place, watched: new Map(), isClosed: false };
  return {
    stopCommand: (target: CommandStopTarget): Promise<CommandStopResult> => stopCommandUnder(stops, target),
    watchCommand: (target: CommandStopTarget): Promise<boolean> | undefined =>
      watchCommandUnder(stops, target),
    close: (): void => {
      stops.isClosed = true;
    },
  };
}

export type { WitnessLaunches };
export { unwitnessedCommandStops, witnessLaunchesOf };
