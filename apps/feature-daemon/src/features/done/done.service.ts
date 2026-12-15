import type { Clock, TimerId } from "#kernel/clock.port.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import type { JournalRepository } from "#kernel/journal.repository.ts";
import type { Logger } from "#kernel/logger.port.ts";
import { formatPrincipal, type Principal } from "#kernel/principal.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import { formatSeatId } from "#kernel/seat-id.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { decideDone, readRun, refusalReason } from "./done.policy.ts";
import type { DoneRuns } from "./done.port.ts";
import type { DoneRepository } from "./done.repository.ts";
import type { DoneRecord, DoneRefusal, DoneRun, RunReading, UndeliveredWork } from "./done.types.ts";

/**
 * How long after an accepted Done its run is stopped when the caller has not hung up by then. The stop revokes
 * the seat's token and drops its connections, so it waits for the caller to read its receipt and hang up first.
 */
const DONE_STOP_GRACE_MS = 2000;

/** How many runs' last refused Done the service remembers for `result`; the oldest is forgotten first. */
const MAX_REMEMBERED_REFUSALS = 256;

const NOTHING_UNDELIVERED: UndeliveredWork = { queued: 0, unconfirmed: 0, turns: 0 };

/** The facts of a seat with no recorded run. */
const NO_RUN_FACTS = {
  episodeSeat: undefined,
  isLive: false,
  record: undefined,
  end: undefined,
  workId: undefined,
  lastRefusal: undefined,
} as const;

interface DoneState {
  readonly results: DoneRepository;
  readonly runs: DoneRuns;
  readonly journal: JournalRepository;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly stopGraceMs: number;
  readonly lastRefusals: Map<EpisodeId, string>;
}

/** One accepted Done's stop, issued once: at the caller's hang-up or at the grace's end, whichever is first. */
interface PendingStop {
  isIssued: boolean;
  timer: TimerId | undefined;
}

function issueStop(state: DoneState, run: DoneRun, pending: PendingStop): void {
  if (pending.isIssued) {
    return;
  }
  pending.isIssued = true;
  if (pending.timer !== undefined) {
    state.clock.clearTimer(pending.timer);
  }
  void state.runs.stop(run).then(undefined, (error: unknown) => {
    state.logger.error("stopping a run after its Done failed", {
      seat: run.seat,
      episode: formatSeatId(run.episode),
      error,
    });
  });
}

/**
 * Stops the run once its receipt has been answered. The receipt is written in the turn after the verb answers, so
 * a stop issued no earlier than the caller's hang-up or the next timer cannot destroy the connection before it.
 */
function scheduleStop(state: DoneState, run: DoneRun, signal: AbortSignal | undefined): void {
  const pending: PendingStop = { isIssued: false, timer: undefined };
  const issue = (): void => issueStop(state, run, pending);
  pending.timer = state.clock.setTimer(state.stopGraceMs, issue);
  if (signal === undefined) {
    return;
  }
  if (signal.aborted) {
    state.clock.defer(issue);
    return;
  }
  signal.addEventListener("abort", issue, { once: true });
}

function rememberRefusal(state: DoneState, episode: EpisodeId, reason: string): void {
  state.lastRefusals.delete(episode);
  state.lastRefusals.set(episode, reason);
  if (state.lastRefusals.size > MAX_REMEMBERED_REFUSALS) {
    const oldest = state.lastRefusals.keys().next();
    if (oldest.done !== true) {
      state.lastRefusals.delete(oldest.value);
    }
  }
}

function journalRefusal(state: DoneState, run: DoneRun | undefined, refusal: DoneRefusal): void {
  const reason = refusalReason(refusal);
  if (run !== undefined) {
    rememberRefusal(state, run.episode, reason);
  }
  state.journal.append({
    kind: "seat_done_refused",
    seat: run?.seat,
    episode: run?.episode,
    body: { reason },
  });
}

function callerOf(principal: Principal): SeatName | undefined {
  if (principal.kind === "seat") {
    return principal.seat;
  }
  return undefined;
}

function recordDone(state: DoneState, run: DoneRun, request: DoneRequest): DoneRecord {
  const kept = state.results.record({
    episode: run.episode,
    seat: run.seat,
    result: request.result,
    doneAt: state.clock.now(),
    workId: request.workId,
  });
  state.lastRefusals.delete(run.episode);
  state.journal.append({
    kind: "seat_done",
    seat: run.seat,
    episode: run.episode,
    body: { workId: kept.workId ?? null, resultLength: kept.result.length },
  });
  return kept;
}

/** What the caller's run holds now: its live run, its recorded Done, its current work and what has not reached it. */
interface CallerRun {
  readonly run: DoneRun | undefined;
  readonly recorded: DoneRecord | undefined;
  readonly currentWork: string | undefined;
  readonly undelivered: UndeliveredWork;
}

function callerRunOf(
  state: DoneState,
  caller: SeatName | undefined,
  askedWork: string | undefined,
): CallerRun {
  if (caller === undefined) {
    return { run: undefined, recorded: undefined, currentWork: undefined, undelivered: NOTHING_UNDELIVERED };
  }
  const run = state.runs.liveRun(caller);
  if (run === undefined) {
    return { run, recorded: undefined, currentWork: undefined, undelivered: NOTHING_UNDELIVERED };
  }
  return {
    run,
    recorded: state.results.get(run.episode),
    currentWork: state.results.workOf(run.episode)?.workId,
    undelivered: state.runs.undeliveredTo(run, askedWork),
  };
}

function done(state: DoneState, request: DoneRequest): Result<DoneReceipt, DoneRefusal> {
  const caller = callerOf(request.principal);
  const current = callerRunOf(state, caller, request.workId);
  const { run } = current;
  const decision = decideDone({
    ...current,
    caller,
    principal: formatPrincipal(request.principal),
    askedWork: request.workId,
  });
  switch (decision.kind) {
    case "refuse":
      journalRefusal(state, run, decision.refusal);
      return err(decision.refusal);
    case "repeat":
      if (run !== undefined) {
        scheduleStop(state, run, request.connectionLost);
      }
      return ok({ record: decision.record, isRepeated: true });
    default: {
      const record = recordDone(state, decision.run, request);
      scheduleStop(state, decision.run, request.connectionLost);
      return ok({ record, isRepeated: false });
    }
  }
}

function readSeatRun(state: DoneState, seat: SeatName, episode: EpisodeId | undefined): RunReading {
  const live = state.runs.liveRun(seat);
  const target = episode ?? live?.episode ?? state.runs.latestRun(seat);
  if (target === undefined) {
    return readRun({ ...NO_RUN_FACTS, seat, episode: undefined });
  }
  const stored = state.runs.storedRun(target);
  return readRun({
    seat,
    episode: target,
    episodeSeat: stored?.seat,
    isLive: live?.episode === target,
    record: state.results.get(target),
    end: stored?.end,
    workId: state.results.workOf(target)?.workId,
    lastRefusal: state.lastRefusals.get(target),
  });
}

function read(state: DoneState, seat: SeatName, episode: EpisodeId | undefined): RunReading {
  try {
    return readSeatRun(state, seat, episode);
  } catch (error) {
    state.logger.error("a seat's run could not be read for result", { seat, error });
    return { state: "unknown", seat, episode, reason: "the run's record could not be read" };
  }
}

/**
 * Why a message to a seat is refused before it is queued, or undefined. A run that recorded its Done takes no new
 * message, which would be lost when the run stops. A work id binds only to a running seat, and only to the run the
 * message is for.
 */
function admitMessage(state: DoneState, message: MessageAdmission): string | undefined {
  const run = state.runs.liveRun(message.seat);
  if (run !== undefined && state.results.get(run.episode) !== undefined) {
    return `seat-closing: seat ${message.seat} recorded its Done for ${formatSeatId(run.episode)} and its run is ending; start or resume it to send more`;
  }
  if (message.workId === undefined) {
    return undefined;
  }
  if (run === undefined) {
    return `work-id-needs-running-seat: seat ${message.seat} has no live run for work ${JSON.stringify(message.workId)}`;
  }
  if (message.recipientEpisode !== undefined && message.recipientEpisode !== run.episode) {
    return `work-id-wrong-run: ${formatSeatId(message.recipientEpisode)} is not seat ${message.seat}'s live run`;
  }
  return undefined;
}

/** A repeat of an accepted message (its idempotency key) binds nothing again, so it never moves the run's work back. */
function bindWork(state: DoneState, seat: SeatName, sent: { workId: string; messageId: string }): void {
  const run = state.runs.liveRun(seat);
  if (run !== undefined && state.results.workOfMessage(sent.messageId) === undefined) {
    state.results.setWork({ episode: run.episode, ...sent, setAt: state.clock.now() });
  }
}

export interface DoneRequest {
  readonly principal: Principal;
  readonly result: string;
  readonly workId: string | undefined;
  /** Aborts when the caller's connection closes, which is when the run is stopped. */
  readonly connectionLost?: AbortSignal | undefined;
}

/** An accepted Done's receipt: the record the store keeps for the run, and whether an earlier Done made it. */
export interface DoneReceipt {
  readonly record: DoneRecord;
  readonly isRepeated: boolean;
}

/** A message about to be queued for a seat, as the Done gate judges it. */
export interface MessageAdmission {
  readonly seat: SeatName;
  readonly workId: string | undefined;
  readonly recipientEpisode: EpisodeId | undefined;
}

export interface DoneServiceDeps {
  readonly results: DoneRepository;
  readonly runs: DoneRuns;
  readonly journal: JournalRepository;
  readonly clock: Clock;
  readonly logger: Logger;
  /** How long an accepted Done waits for its caller to hang up before stopping the run. Default 2 s. */
  readonly stopGraceMs?: number | undefined;
}

/** A seat's own Done, the reading of a run's end, and the gate a message to a seat passes first. */
export interface DoneService {
  /** Decides, records and schedules the stop in one synchronous step; a refusal changes nothing. */
  done(request: DoneRequest): Result<DoneReceipt, DoneRefusal>;
  /** One run of the seat: the asked episode, or its live run, or its latest. */
  read(seat: SeatName, episode: EpisodeId | undefined): RunReading;
  admitMessage(message: MessageAdmission): string | undefined;
  /** Makes the work id the seat's live run's current work, once its message was accepted. */
  bindWork(seat: SeatName, sent: { workId: string; messageId: string }): void;
}

export function createDoneService(deps: DoneServiceDeps): DoneService {
  const state: DoneState = {
    results: deps.results,
    runs: deps.runs,
    journal: deps.journal,
    clock: deps.clock,
    logger: deps.logger,
    stopGraceMs: deps.stopGraceMs ?? DONE_STOP_GRACE_MS,
    lastRefusals: new Map<EpisodeId, string>(),
  };
  return {
    done: (request: DoneRequest): Result<DoneReceipt, DoneRefusal> => done(state, request),
    read: (seat: SeatName, episode: EpisodeId | undefined): RunReading => read(state, seat, episode),
    admitMessage: (message: MessageAdmission): string | undefined => admitMessage(state, message),
    bindWork: (seat: SeatName, sent: { workId: string; messageId: string }): void =>
      bindWork(state, seat, sent),
  };
}
