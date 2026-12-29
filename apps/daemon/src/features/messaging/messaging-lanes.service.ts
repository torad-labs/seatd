import type { SeatName } from "#kernel/seat-name.ts";
import type { StoredDelivery } from "./delivery.types.ts";
import { driveLane } from "./messaging-actuation.service.ts";
import { settleInterrupted } from "./messaging-outbox.service.ts";
import type { MessagingState } from "./messaging-state.service.ts";

/** A lane is one seat's rows on one route: the unit that goes strictly in order. */
function laneKey(row: StoredDelivery): string {
  return JSON.stringify([row.recipient, row.delivery ?? "terminal"]);
}

type Lane = [StoredDelivery, ...StoredDelivery[]];

function joinLane(lanes: Map<string, Lane>, row: StoredDelivery): void {
  const key = laneKey(row);
  const lane = lanes.get(key);
  if (lane === undefined) {
    lanes.set(key, [row]);
  } else {
    lane.push(row);
  }
}

/** What a look at the lanes is given: where a failure goes, and whether a lane is being driven already. */
interface LaneLook {
  readonly recipient?: SeatName | undefined;
  readonly failures: unknown[];
  isBusy(key: string): boolean;
}

/** A held row joins its lane; any other row `actuating` is settled where it is, and a failure to settle joins `failures`. */
function joinOrSettle(
  state: MessagingState,
  into: { readonly lanes: Map<string, Lane>; readonly failures: unknown[] },
  row: StoredDelivery,
): void {
  if (row.heldAt !== undefined) {
    joinLane(into.lanes, row);
    return;
  }
  try {
    settleInterrupted(state, row);
  } catch (error) {
    into.failures.push(error);
  }
}

/**
 * The rows to drive now, by lane. `isBusy` says whether a lane is being driven already, and notes that it has
 * more to look at; a busy lane's rows are left alone, since one of them may be in its paste. Any other row still
 * `actuating` was left there by an earlier daemon or cycle: a held row was never submitted and waits for its
 * modal. Any other was left between its intent write and the write of its outcome, so it may have been
 * submitted; settling it types nothing, so it is settled here rather than in its seat's lane, and a failure to
 * settle it joins `failures`.
 */
function collectLanes(state: MessagingState, options: LaneLook): Map<string, Lane> {
  const { failures, isBusy } = options;
  const lanes = new Map<string, Lane>();
  for (const row of state.repository.listByState("actuating", options.recipient)) {
    if (!isBusy(laneKey(row))) {
      joinOrSettle(state, { lanes, failures }, row);
    }
  }
  for (const row of state.repository.listByState("queued", options.recipient)) {
    if (!isBusy(laneKey(row))) {
      joinLane(lanes, row);
    }
  }
  return lanes;
}

/** A lane being driven now; `isDirty` says a look found more rows for it while it ran. */
interface RunningLane {
  isDirty: boolean;
}

/** The lanes being driven now, by key. Memory only: a lane is running only while this daemon drives it. */
type RunningLanes = Map<string, RunningLane>;

/**
 * Whether the lane is being driven, noting that it has more to look at when it is. A lane drives its rows
 * strictly one after another, so a look that finds it running leaves its rows to it, and the lane looks again
 * once its pass ends.
 */
function claimBusy(running: RunningLanes, key: string): boolean {
  const lane = running.get(key);
  if (lane === undefined) {
    return false;
  }
  lane.isDirty = true;
  return true;
}

/** A lane a look started: its key, its running mark and the rows it begins with. */
interface StartedLane {
  readonly key: string;
  readonly entry: RunningLane;
  readonly recipient: SeatName;
  readonly rows: readonly StoredDelivery[];
}

/**
 * Drives one lane until a pass ends with nothing new to look at: a look that came while it ran made it look
 * again, so a row that arrived behind a slow one is driven as soon as the slow one settles, not at the next look.
 */
async function runLane(state: MessagingState, running: RunningLanes, lane: StartedLane): Promise<unknown[]> {
  try {
    return await drivePass(state, running, { lane, rows: lane.rows });
  } finally {
    release(running, lane);
  }
}

/** Ends the lane's run, unless a later run of the same lane has begun since. */
function release(running: RunningLanes, lane: StartedLane): void {
  if (running.get(lane.key) === lane.entry) {
    running.delete(lane.key);
  }
}

/**
 * One pass over the lane's rows. A lane that no look touched while it ran is released in the same turn it
 * settled in, so a look that comes after finds it free rather than marking a lane that has ended.
 */
async function drivePass(
  state: MessagingState,
  running: RunningLanes,
  pass: { readonly lane: StartedLane; readonly rows: readonly StoredDelivery[] },
): Promise<unknown[]> {
  const { lane, rows } = pass;
  const failures: unknown[] = [...(await driveLane(state, rows))];
  if (!lane.entry.isDirty) {
    release(running, lane);
    return failures;
  }
  lane.entry.isDirty = false;
  // Only this lane is looked at again: marking a sibling would make two held lanes send each other round forever.
  const again = collectLanes(state, {
    failures,
    recipient: lane.recipient,
    isBusy: (other: string): boolean => other !== lane.key,
  });
  const next = await drivePass(state, running, { lane, rows: again.get(lane.key) ?? [] });
  return [...failures, ...next];
}

/**
 * One look at the outbox. Every seat/route lane not already being driven starts at once, whatever other lanes
 * are in the middle of: a row waiting on its seat's input (behind an operator's submit, or a closed loop that
 * takes its 10 s) holds back only the rows behind it to that same seat and route. A lane already being driven
 * keeps its rows and looks again when its pass ends. The look settles once the lanes it started have, so the
 * daemon's quiesce, which waits on every look in flight, waits on every paste begun.
 */
export async function pumpActuation(
  state: MessagingState,
  { running, recipient }: { readonly running: RunningLanes; readonly recipient: SeatName | undefined },
): Promise<unknown[]> {
  const failures: unknown[] = [];
  const lanes = collectLanes(state, {
    failures,
    recipient,
    isBusy: (key: string): boolean => claimBusy(running, key),
  });
  const started = [...lanes].map(([key, rows]) => {
    const entry: RunningLane = { isDirty: false };
    running.set(key, entry);
    const [head] = rows;
    return runLane(state, running, { key, entry, rows, recipient: head.recipient });
  });
  const laneFailures = await Promise.all(started);
  return [...failures, ...laneFailures.flat()];
}

export type { RunningLanes };
