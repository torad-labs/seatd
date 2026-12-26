import type { ProcessFacts } from "@seatd/host/process-facts.port";
import { readLaunchArrivalsSync } from "../adapters/host-files/launch-witness-files.adapter.ts";
import { hostSignals, hostStartForm, signalsOver } from "../composition/platform.ts";
import { originScopeOf } from "./acp-carried-launches.policy.ts";
import { afterSignal, type SignalDelivery } from "./acp-command-signal.policy.ts";
import { type RecordScope, type WitnessedGroup, witnessedGroupOf } from "./acp-command-stop.policy.ts";
import { isEarlierLaunchWitnessed } from "./acp-command-stop-earlier.adapter.ts";
import {
  forgetIntent,
  markOf,
  noteIntent,
  noteSent,
  type StopMark,
} from "./acp-command-stop-markers.adapter.ts";
import {
  FIRST_LOOK_MS,
  joinedAnswer,
  type LaunchGroup,
  LONGEST_LOOK_MS,
  processReadsOf,
  type StopPlace,
  type Stops,
  uncertainAnswer,
  unsignalledAnswer,
  watch,
} from "./acp-command-watch.adapter.ts";
import { describeError } from "./acp-error.policy.ts";
import { type ArrivalForm, earlierArrivalOf, launchIdentityOf } from "./acp-launch-identity.policy.ts";
import type { CommandStopResult, CommandStopTarget, ConnectionLaunches } from "./acp-session-deps.types.ts";

/*
 * Stops a command `agy` runs, for a Desktop `stop_task`. Only the launch the connection's own witness recorded
 * (`acp-launch-witness.adapter.ts`) is ever signalled, and only as the process group its witnessed shell still leads:
 * the recorded pid, in the life the record names by its start. A launch is named by its invocation's token, which its
 * row was bound to when it was drawn: nothing is looked up again by a name at the press, and nothing is matched by
 * command line, parentage, age or a bare pid. So no other session's command, no other call of the same id and no
 * process the number went to since can be the one touched. One read of the pid says its start and its group, and the
 * signal follows that read in the same turn, with nothing awaited between them. A pid and a start name a process only
 * in the pid space and on the boot they were recorded in: where either is not known, of the folder or of this host,
 * no launch is verified, on a live connection as in a folder taken over, and nothing is signalled or watched.
 *
 * A signal is a request. The stop is answered as `stopped` only once every process of the group has been seen to have
 * ended; a group that outlives the wait is answered as `pending`, and is watched until it ends or its connection
 * closes. A press of Stop alone sends a launch SIGTERM at most once, whichever connection or translator is asked: what
 * was done is written in the launch's folder before the signal and completed after it
 * (`acp-command-stop-markers.adapter.ts`), and a launch with any such mark is only watched. A mark completed says the
 * signal was sent, and a later stop joins it. A mark left unfinished, or one that cannot be read, says only that it may
 * have been: that stop is `uncertain`, is never said to have signalled, and the command's later end is not called its
 * doing. So is a stop of a launch whose mark is missing: that is lost history, never proof that nothing was sent. The
 * person is then asked (`acp-command-stop-ask.service.ts`), and what they choose is sent (`CommandStopTarget.again`) to
 * the group, verified anew. A stop whose mark cannot be written is made all the same: only its record is lost.
 *
 * The same watch can be begun with no signal at all (`watchCommand`), for a command whose turn was interrupted from
 * under it: it says when the launch's group is seen gone, and a stop of that launch afterwards still signals it once.
 *
 * A group the witnessed shell no longer leads is named by a number alone (`acp-command-stop.policy.ts`). With no
 * process left in it the command is no longer running; with any left, whose they are cannot be verified, and nothing
 * is signalled. What runs in a group is read in `acp-command-group.adapter.ts`.
 *
 * One launch is verified otherwise: one whose only arrival is the build before this one's, written by a shim that
 * could not reach this build's helper. It is stopped by that build's proof (`acp-command-stop-earlier.adapter.ts`),
 * on the host it was recorded on, signalled once and watched as any launch is. Where that proof does not hold it is
 * what any older record is, of no known process (`unversioned`), and it is not watched for an interrupt.
 */

interface RecordedLaunch {
  readonly token: string;
  readonly pid: number;
  readonly start: string;
  readonly form: ArrivalForm;
}

/** A launch whose one arrival is the build before this one's: its pid and when it arrived, and no start. */
interface EarlierRecorded {
  readonly token: string;
  readonly pid: number;
  readonly atMs: number;
  readonly form: "earlier";
}

/** The launch the connection witnessed under the target's token, or the refusal reading its record produced. */
function recordedLaunchOf(
  place: StopPlace,
  target: CommandStopTarget,
): CommandStopResult | RecordedLaunch | EarlierRecorded {
  const { token } = target;
  if (token === undefined || place.witnessDir === undefined) {
    return { outcome: "unidentified" };
  }
  let arrivals: string | undefined;
  try {
    arrivals = readLaunchArrivalsSync(place.witnessDir, token);
  } catch (error: unknown) {
    // A record that is not there to be read as this user's private record tells of no launch: nothing is signalled.
    place.log?.(
      `seatd-pipe: stop_task ${target.taskId}: its launch record could not be read (${describeError(error)})`,
    );
    return { outcome: "unidentified" };
  }
  if (arrivals === undefined) {
    return { outcome: "unidentified" };
  }
  const identity = launchIdentityOf(arrivals);
  if (identity.kind === "one") {
    return { token, pid: identity.pid, start: identity.start, form: identity.form };
  }
  const earlier = earlierArrivalOf(arrivals);
  if (identity.kind !== "unversioned" || earlier === undefined) {
    return { outcome: identity.kind };
  }
  return { token, ...earlier, form: "earlier" };
}

/** Why a group the witnessed shell does not lead is not signalled. */
const LEADERLESS: Readonly<Record<"absent" | "replaced", string>> = {
  absent: "the witnessed shell has exited, and what remains of its group cannot be verified as this launch's",
  replaced: "another process has the witnessed shell's pid, and whose that group is cannot be verified",
};

/** What a stop answers for a launch whose group is not the witnessed shell's to signal. */
async function refusedAnswer(
  stops: Stops,
  refused: { readonly taskId: string; readonly group: Exclude<WitnessedGroup, { readonly kind: "live" }> },
): Promise<CommandStopResult> {
  const { taskId, group } = refused;
  if (group.kind === "unverified") {
    stops.place.log?.(`seatd-pipe: stop_task ${taskId}: nothing was signalled; ${group.reason}`);
    return { outcome: "unverified" };
  }
  return await unsignalledAnswer(stops, { pgid: group.pgid, taskId, why: LEADERLESS[group.why] });
}

/** What a press of Stop sends a launch's group, unless the person chose another signal for one signalled before. */
const STOP_SIGNAL = "SIGTERM";

/**
 * Reads the witnessed shell and, when it is that very life leading its own group, signals the group: the read and the
 * signal are one turn, with nothing awaited between them, and the group is reached through any process still in it
 * (`ProcessSignals.signalGroup`). Answers what was read when nothing was signalled.
 */
function signalWitnessed(
  launch: RecordedLaunch,
  how: {
    readonly facts: ProcessFacts;
    readonly ownForm: ArrivalForm | undefined;
    readonly scope: RecordScope;
    readonly signal: string;
  },
): SignalDelivery | Exclude<WitnessedGroup, { readonly kind: "live" }> {
  const { ownForm, scope } = how;
  const fact = how.facts.fact(launch.pid);
  const group = witnessedGroupOf(launch, { fact, ownForm, scope });
  if (group.kind !== "live") {
    return group;
  }
  if (fact.kind !== "known") {
    return "unknown";
  }
  const leader = { kind: "life", start: fact.value.start } as const;
  return signalsOver(how.facts).signalGroup({ pgid: group.pgid, leader }, how.signal);
}

/**
 * Signals the group of a launch the earlier build's proof holds of, through any process still in it: the proof says
 * the group is the launch's, and the recorded shell, whose start no record of that build holds, may have exited,
 * reaped or not, leaving its children in the group.
 */
function signalEarlier(pgid: number, signal: string): SignalDelivery {
  return hostSignals().signalGroup({ pgid, leader: { kind: "unread" } }, signal);
}

/** Signals a launch verified live, with what is done written before and after it. `before` is what it had been sent. */
async function signalMarked(
  stops: Stops,
  group: LaunchGroup,
  how: { readonly before: StopMark; signal(): ReturnType<typeof signalWitnessed> },
): Promise<CommandStopResult> {
  const { place } = stops;
  const { token, taskId } = group;
  if (!noteIntent(place, token)) {
    place.log?.(`seatd-pipe: stop_task ${taskId}: a later stop will not know that this one was made`);
  }
  const done = how.signal();
  const wasSent = typeof done === "string" && afterSignal(done).mark === "sent";
  if (wasSent || how.before === "sent") {
    noteSent(place, token);
  } else if (how.before === "none") {
    forgetIntent(place, token);
  }
  if (typeof done !== "string") {
    return await refusedAnswer(stops, { taskId, group: done });
  }
  const next = afterSignal(done).answer;
  if (next === "joined") {
    // A watch begun for an interrupt is this stop's too: the launch is watched once.
    return await joinedAnswer(stops, group, { isEarlier: false });
  }
  if (next === "none") {
    return { outcome: "none" };
  }
  return await unsignalledAnswer(stops, { ...group, why: "the system refused the signal" });
}

/** What sends the launch the signal the target asks for, once it was verified; or why nothing may be sent. */
async function signalOf(
  stops: Stops,
  launch: RecordedLaunch | EarlierRecorded,
  target: CommandStopTarget,
): Promise<CommandStopResult | (() => ReturnType<typeof signalWitnessed>)> {
  const { taskId, again: signal = STOP_SIGNAL } = target;
  if (launch.form === "earlier") {
    // On the host that recorded it, and by that build's proof: otherwise it is what any older record is, unknown.
    const isOurs =
      stops.scope === "same" && (await isEarlierLaunchWitnessed({ rootPid: process.pid, ...launch }));
    if (!isOurs) {
      return { outcome: "unversioned" };
    }
    return (): SignalDelivery => signalEarlier(launch.pid, signal);
  }
  const facts = processReadsOf(stops.place, taskId);
  if (facts === undefined) {
    return { outcome: "unverified" };
  }
  const how = { facts, ownForm: stops.ownForm, scope: stops.scope, signal };
  const group = witnessedGroupOf(launch, { ...how, fact: facts.fact(launch.pid) });
  if (group.kind !== "live") {
    return await refusedAnswer(stops, { taskId, group });
  }
  return (): ReturnType<typeof signalWitnessed> => signalWitnessed(launch, how);
}

/** What stopping a command did: its witnessed group signalled once and watched, or why nothing was signalled. */
async function stopCommandUnder(stops: Stops, target: CommandStopTarget): Promise<CommandStopResult> {
  const { place } = stops;
  if (stops.isClosed) {
    // Its connection ended, or its folder was let go: whoever holds the folder now makes its stops, and nobody here.
    place.log?.(`seatd-pipe: stop_task ${target.taskId}: nothing was signalled; its connection is closed`);
    return { outcome: "unverified" };
  }
  const launch = recordedLaunchOf(place, target);
  if ("outcome" in launch) {
    return launch;
  }
  const marked = { ...target, token: launch.token, pgid: launch.pid };
  if (target.again === undefined && stops.watched.get(launch.token)?.isSignalled === true) {
    return await joinedAnswer(stops, marked, { isEarlier: true });
  }
  const signal = await signalOf(stops, launch, target);
  if (typeof signal !== "function") {
    return signal;
  }
  const before = markOf(place, launch.token);
  if (target.again !== undefined || before === "none") {
    return await signalMarked(stops, marked, { before, signal });
  }
  if (before === "sent") {
    // Signalled before, on this connection or another: this stop joins that one, and the person says what follows.
    return await joinedAnswer(stops, marked, { isEarlier: true });
  }
  // A stop was begun and nothing says it was sent, or nothing says whether one was begun at all. One that may have
  // been sent is not claimed, and the person says whether it is sent again.
  place.log?.(
    `seatd-pipe: stop_task ${target.taskId}: nothing was signalled; an earlier stop of it may have been sent`,
  );
  return await uncertainAnswer(stops, marked);
}

/**
 * Watches a witnessed launch and signals nothing: `true` once no process of its group runs, `false` when the
 * connection closes first. Nothing when the launch cannot be verified as this connection's, so that nothing can be
 * seen of it. A group the witnessed shell no longer leads is watched too: that none of it runs is all a stop reads of
 * it either.
 */
function watchCommandUnder(stops: Stops, target: CommandStopTarget): Promise<boolean> | undefined {
  const launch = recordedLaunchOf(stops.place, target);
  if (stops.isClosed || "outcome" in launch || launch.form === "earlier") {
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
  const group = witnessedGroupOf(launch, {
    fact: facts.fact(launch.pid),
    ownForm: stops.ownForm,
    scope: stops.scope,
  });
  if (group.kind === "unverified") {
    return undefined;
  }
  return watch(stops, { token: launch.token, pgid: group.pgid, taskId: target.taskId }).ended;
}

/**
 * Watches a launch the hook announced (`watchCommand`), from when its shell has recorded itself: `agy` may tell of a
 * command it left running before that shell is under way.
 */
function commandEndUnder(stops: Stops, target: CommandStopTarget): Promise<boolean> {
  const seen = Promise.withResolvers<boolean>();
  const look = (wait: number): void => {
    if (stops.isClosed) {
      seen.resolve(false);
      return;
    }
    const launch = recordedLaunchOf(stops.place, target);
    if ("outcome" in launch && launch.outcome === "unidentified") {
      setTimeout(look, wait, Math.min(wait * 2, LONGEST_LOOK_MS)).unref();
      return;
    }
    seen.resolve(watchCommandUnder(stops, target) ?? false);
  };
  look(FIRST_LOOK_MS);
  return seen.promise;
}

/** A connection's command stops, and the end of its watches when the connection ends. */
interface WitnessLaunches extends ConnectionLaunches {
  /** `true` once the launch announced with the token ended; `false` when that cannot be seen. */
  commandEnds(target: CommandStopTarget): Promise<boolean>;
  /** Ends every watch; a stop still `pending` settles with nothing seen. */
  close(): void;
}

/** Command stops through the witness of one connection, and only it. */
function witnessLaunchesOf(place: StopPlace): WitnessLaunches {
  const stops: Stops = {
    place,
    ownForm: place.ownForm ?? hostStartForm(),
    scope: originScopeOf(place.origin, place.host),
    watched: new Map(),
    isClosed: false,
  };
  return {
    stopCommand: (target: CommandStopTarget): Promise<CommandStopResult> => stopCommandUnder(stops, target),
    watchCommand: (target: CommandStopTarget): Promise<boolean> | undefined =>
      watchCommandUnder(stops, target),
    commandEnds: (target: CommandStopTarget): Promise<boolean> => commandEndUnder(stops, target),
    close: (): void => {
      stops.isClosed = true;
    },
  };
}

export type { WitnessLaunches };
export { witnessLaunchesOf };
