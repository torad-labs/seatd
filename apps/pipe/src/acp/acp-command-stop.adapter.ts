import type { ProcessFacts } from "@seatd/host/process-facts.port";
import type { Delivery } from "@seatd/host/process-signals.port";
import { messageOf } from "@seatd/protocol/thrown-error";
import { readLaunchArrivalsSync } from "../adapters/host-files/launch-witness-files.adapter.ts";
import { hostStartForm, signalsOver } from "../composition/platform.ts";
import { originScopeOf } from "./acp-carried-launches.policy.ts";
import { type WitnessedGroup, witnessedGroupOf } from "./acp-command-stop.policy.ts";
import {
  FIRST_LOOK_MS,
  joinedAnswer,
  LONGEST_LOOK_MS,
  processReadsOf,
  type StopPlace,
  type Stops,
  unsignalledAnswer,
  watch,
} from "./acp-command-watch.adapter.ts";
import { type ArrivalForm, launchIdentityOf } from "./acp-launch-identity.policy.ts";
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
 * no launch is verified, and nothing is signalled or watched.
 *
 * A signal is a request. The stop is answered as `stopped` only once every process of the group has been seen to have
 * ended; a group that outlives the wait is answered as `pending`, and is watched until it ends or its connection
 * closes. While that watch goes on, another stop of the same launch waits on it and sends nothing more. Nothing is
 * written of a stop.
 *
 * The same watch can be begun with no signal at all (`watchCommand`), for a command whose turn was interrupted from
 * under it: it says when the launch's group is seen gone, and a stop of that launch afterwards still signals it once.
 *
 * A group the witnessed shell no longer leads is named by a number alone (`acp-command-stop.policy.ts`). With no
 * process left in it the command is no longer running; with any left, whose they are cannot be verified, and nothing
 * is signalled. What runs in a group is read in `acp-command-group.adapter.ts`.
 */

interface RecordedLaunch {
  readonly token: string;
  readonly pid: number;
  readonly start: string;
  readonly form: ArrivalForm;
}

/** The launch the connection witnessed under the target's token, or the refusal reading its record produced. */
function recordedLaunchOf(place: StopPlace, target: CommandStopTarget): CommandStopResult | RecordedLaunch {
  const { token } = target;
  if (token === undefined) {
    return { outcome: "unidentified" };
  }
  let arrivals: string | undefined;
  try {
    arrivals = readLaunchArrivalsSync(place.witnessDir, token);
  } catch (error: unknown) {
    // A record that is not there to be read as this user's private record tells of no launch: nothing is signalled.
    place.log?.(
      `seatd-pipe: stop_task ${target.taskId}: its launch record could not be read (${messageOf(error)})`,
    );
    return { outcome: "unidentified" };
  }
  if (arrivals === undefined) {
    return { outcome: "unidentified" };
  }
  const identity = launchIdentityOf(arrivals);
  if (identity.kind !== "one") {
    return { outcome: identity.kind };
  }
  return { token, pid: identity.pid, start: identity.start, form: identity.form };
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

/** What a press of Stop sends a launch's group. */
const STOP_SIGNAL = "SIGTERM";

/**
 * Reads the witnessed shell and, when it is that very life leading its own group, signals the group: the read and the
 * signal are one turn, with nothing awaited between them, and the group is reached through any process still in it
 * (`ProcessSignals.signalGroup`). Answers what was read when nothing was signalled.
 */
function signalWitnessed(
  stops: Stops,
  launch: RecordedLaunch,
  facts: ProcessFacts,
): Delivery | Exclude<WitnessedGroup, { readonly kind: "live" }> {
  const fact = facts.fact(launch.pid);
  const group = witnessedGroupOf(launch, { fact, ownForm: stops.ownForm, scope: stops.scope });
  if (group.kind !== "live") {
    return group;
  }
  if (fact.kind !== "known") {
    return "unknown";
  }
  const leader = { kind: "life", start: fact.value.start } as const;
  return signalsOver(facts).signalGroup({ pgid: group.pgid, leader }, STOP_SIGNAL);
}

/** What stopping a command did: its witnessed group signalled and watched, or why nothing was signalled. */
async function stopCommandUnder(stops: Stops, target: CommandStopTarget): Promise<CommandStopResult> {
  const { place } = stops;
  const { taskId } = target;
  if (stops.isClosed) {
    place.log?.(`seatd-pipe: stop_task ${taskId}: nothing was signalled; its connection is closed`);
    return { outcome: "unverified" };
  }
  const launch = recordedLaunchOf(place, target);
  if ("outcome" in launch) {
    return launch;
  }
  const group = { taskId, token: launch.token, pgid: launch.pid };
  if (stops.watched.get(launch.token)?.isSignalled === true) {
    return await joinedAnswer(stops, group);
  }
  const facts = processReadsOf(place, taskId);
  if (facts === undefined) {
    return { outcome: "unverified" };
  }
  const done = signalWitnessed(stops, launch, facts);
  if (typeof done !== "string") {
    return await refusedAnswer(stops, { taskId, group: done });
  }
  if (done === "sent") {
    return await joinedAnswer(stops, group);
  }
  if (done === "gone") {
    return { outcome: "none" };
  }
  // macOS refuses a signal to a group whose processes have all exited, so what is left of it is read again.
  return await unsignalledAnswer(stops, { ...group, why: "the system refused the signal" });
}

/**
 * Watches a witnessed launch and signals nothing: `true` once no process of its group runs, `false` when the
 * connection closes first. Nothing when the launch cannot be verified as this connection's, so that nothing can be
 * seen of it. A group the witnessed shell no longer leads is watched too: that none of it runs is all a stop reads of
 * it either.
 */
function watchCommandUnder(stops: Stops, target: CommandStopTarget): Promise<boolean> | undefined {
  const launch = recordedLaunchOf(stops.place, target);
  if (stops.isClosed || "outcome" in launch) {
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
    ownForm: hostStartForm(),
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
