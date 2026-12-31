import type { Clock } from "#kernel/clock.port.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { ReadingCache } from "./reading-cache.service.ts";
import type {
  ListedActivity,
  StatusActivity,
  StatusActivityState,
  StatusProcessSnapshot,
} from "./status.types.ts";
import { activityOf, reportedStateOf } from "./status-activity.policy.ts";
import type { StatusActivityPort } from "./status-activity.port.ts";
import type { StatusProcessPort } from "./status-process.port.ts";
import type { StatusReading, StatusReadingsPort } from "./status-readings.port.ts";
import type { StatusScreenPort } from "./status-screen.port.ts";
import type { StatusTranscriptPort } from "./status-transcript.port.ts";

/*
 * What status and list read of a seat's execution: its activity and its transcript, each kept for the execution it
 * was read within and never answered for another.
 */

/** What the readings need of the status service's collaborators. */
interface ReadingDeps {
  readonly process: StatusProcessPort;
  readonly transcript: StatusTranscriptPort;
  readonly screen: StatusScreenPort;
  readonly clock: Clock;
  readonly activity?: StatusActivityPort | undefined;
  readonly readings?: StatusReadingsPort | undefined;
}

/**
 * The seat's process as it stood after its activity was read, that activity when one was observed, and whether its
 * program ran in another scope than the seat's own.
 */
interface ActivityReading {
  readonly process: StatusProcessSnapshot;
  readonly activity: StatusActivity | undefined;
  readonly hasChangedScope: boolean;
}

/** One execution of the seat: the episode's id, when the seats service names it, and the process under it. */
function executionOf(process: StatusProcessSnapshot): string {
  return `${process.id ?? ""}:${process.pid ?? ""}`;
}

/** A reading belongs to one execution of the seat, as it stood: running, or exited. */
function versionOf(process: StatusProcessSnapshot): string {
  return `${executionOf(process)}:${process.hasExited}`;
}

// Only policy-authored reasons are safe to share. Adapter diagnostics can contain host details.
function readingOf({ state, source, observedAt, evidence }: StatusActivity): StatusReading {
  const reading: StatusReading = { state, source, at: observedAt };
  if (state === "unknown") {
    return { ...reading, uncertainty: evidence.reason };
  }
  if (evidence.uncertainties.length > 0) {
    return { ...reading, uncertainty: "Process evidence is incomplete." };
  }
  return reading;
}

/**
 * Reads the seat's activity between two looks at its process, `before` being the first. Evidence read across a
 * change of execution belongs to neither, so none of it is kept: the new execution is never judged by its
 * predecessor, and the old one is never judged by what its successor did.
 */
async function readActivityNow(
  deps: ReadingDeps,
  options: { readonly seat: SeatName; readonly before: StatusProcessSnapshot },
): Promise<ActivityReading | undefined> {
  const { seat, before } = options;
  const observation = await deps.activity?.read(seat);
  const processSnapshot = deps.process.describe(seat);
  if (processSnapshot === undefined) {
    return undefined;
  }
  if (executionOf(before) !== executionOf(processSnapshot)) {
    return { process: before, activity: undefined, hasChangedScope: false };
  }
  const hasChangedScope = deps.process.hasChangedScope(seat);
  if (observation === undefined) {
    return { process: processSnapshot, activity: undefined, hasChangedScope };
  }
  const activity = activityOf(processSnapshot.hasExited, observation);
  deps.readings?.noted(seat, readingOf(activity));
  return { process: processSnapshot, activity, hasChangedScope };
}

/** The readings status keeps for each seat's current execution. */
interface StatusReadings {
  readonly activity: ReadingCache<ActivityReading | undefined>;
  readonly assistant: ReadingCache<AssistantReading>;
}

/** The newest assistant text read for one execution of the seat; undefined when the execution changed meanwhile. */
interface AssistantReading {
  readonly execution: string;
  readonly text: string | undefined;
}

function freshActivityOf(
  deps: ReadingDeps,
  options: {
    readonly seat: SeatName;
    readonly activity: StatusActivity | undefined;
    readonly after: StatusProcessSnapshot;
  },
): StatusActivity | undefined {
  const { seat, activity, after } = options;
  if (activity === undefined) {
    return undefined;
  }
  if (after.hasExited) {
    const { silenceMs: _silenceMs, silentSince: _silentSince, ...exited } = activity;
    return exited;
  }
  const screenActivity = deps.screen.activityOf?.(seat);
  const lastOutputAt = screenActivity?.lastOutputAt ?? activity.lastOutputAt;
  const silentSince =
    lastOutputAt ?? screenActivity?.openedAt ?? activity.silentSince ?? after.launch?.startedAt;
  if (silentSince === undefined) {
    return activity;
  }
  const now = deps.clock.now();
  return {
    ...activity,
    lastOutputAt,
    silenceMs: Math.max(0, now - silentSince),
    silentSince,
  };
}

/** The reading as it stands for the seat's process now: none of an execution that has since changed. */
function asNow(
  reading: ActivityReading | undefined,
  after: StatusProcessSnapshot,
  fresh: { readonly deps: ReadingDeps; readonly seat: SeatName },
): ActivityReading {
  if (reading === undefined || versionOf(reading.process) !== versionOf(after)) {
    return { process: after, activity: undefined, hasChangedScope: false };
  }
  const activity = freshActivityOf(fresh.deps, { seat: fresh.seat, activity: reading.activity, after });
  return { ...reading, process: after, activity };
}

/**
 * The seat's activity as status and list report it, from the readings kept for the seat's current execution
 * (reading-cache.service.ts): status takes a new one now, and list answers the one kept while it is fresh, so a list
 * asked right after a status answers the reading that status did. `current` is the seat's process as the caller
 * first saw it, which the reading belongs to; what comes back is as the seat stands after it.
 */
async function readActivity(
  deps: ReadingDeps,
  options: {
    readonly seat: SeatName;
    readonly kept: StatusReadings;
    readonly isNow: boolean;
    readonly current: StatusProcessSnapshot | undefined;
  },
): Promise<ActivityReading | undefined> {
  const { seat, kept, isNow, current } = options;
  if (current === undefined) {
    return undefined;
  }
  const reading = await kept.activity.read(seat, {
    version: versionOf(current),
    isNow,
    read: () => readActivityNow(deps, { seat, before: current }),
  });
  const after = deps.process.describe(seat);
  if (after === undefined) {
    return undefined;
  }
  return asNow(reading, after, { deps, seat });
}

/** The state status reports for the activity of a reading: unknown when it has none. */
function reportedOf(reading: ActivityReading | undefined): StatusActivityState {
  if (reading?.activity === undefined) {
    return "unknown";
  }
  return reportedStateOf(reading.activity.state);
}

function listedOf(reading: ActivityReading | undefined): ListedActivity {
  let active: StatusActivity | undefined;
  if (reading !== undefined && !reading.process.hasExited) {
    active = reading.activity;
  }
  return {
    reported: reportedOf(reading),
    assessed: reading?.activity?.state,
    hasChangedScope: reading?.hasChangedScope === true,
    ...(active?.lastOutputAt !== undefined && { lastOutputAt: active.lastOutputAt }),
    ...(active?.silenceMs !== undefined && { silenceMs: active.silenceMs }),
  };
}

/**
 * Each seat's activity for one list. The seats are read together, and each row then answers the newest reading of
 * its own seat, so a seat whose reading the list waited for holds back no other seat's row: one read again while it
 * waited answers that new reading (docs/architecture.md, Readings).
 */
async function readListActivity(
  deps: ReadingDeps,
  options: { readonly seats: readonly SeatName[]; readonly kept: StatusReadings },
): Promise<ListedActivity[]> {
  const { seats, kept } = options;
  const initial = seats.map((seat) => deps.process.describe(seat));
  const waited = await Promise.all(
    seats.map((seat, index) => readActivity(deps, { seat, kept, isNow: false, current: initial[index] })),
  );
  return seats.map((seat, index) => {
    // The caller's roster rows were captured together before the reads. A slow neighbor
    // must not let a successor's reading appear next to the former owner's PID.
    const before = initial[index];
    const after = deps.process.describe(seat);
    if (before === undefined || after === undefined || versionOf(before) !== versionOf(after)) {
      return listedOf(undefined);
    }
    const latest = kept.activity.newest(seat, versionOf(after))?.value ?? waited[index];
    return listedOf(asNow(latest, after, { deps, seat }));
  });
}

/**
 * The newest assistant text of the seat's transcript, read now, or the last one read when the read is late. A text
 * read while the seat's execution changed is the text of neither, so the reading says none.
 */
async function readAssistant(
  deps: ReadingDeps,
  options: {
    readonly seat: SeatName;
    readonly kept: StatusReadings;
    readonly current: StatusProcessSnapshot;
  },
): Promise<AssistantReading | undefined> {
  const { seat, kept, current } = options;
  const execution = executionOf(current);
  const read = async (): Promise<AssistantReading> => {
    const text = await deps.transcript.latestAssistant(seat);
    const after = deps.process.describe(seat);
    if (after === undefined || executionOf(after) !== execution) {
      return { execution, text: undefined };
    }
    return { execution, text };
  };
  return await kept.assistant.read(seat, { version: versionOf(current), isNow: true, read });
}

export { asNow, executionOf, readActivity, readAssistant, readListActivity, reportedOf, type StatusReadings };
