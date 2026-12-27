import type { EpisodeId } from "#kernel/episode-id.ts";
import { formatSeatId } from "#kernel/seat-id.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type {
  DoneDecision,
  DoneEpisode,
  DoneRecord,
  DoneRefusal,
  RecordedEnd,
  RunReading,
  UndeliveredWork,
} from "./done.types.ts";

/** Everything a Done is decided on, read in the one dispatch step the decision is made in. */
interface DoneFacts {
  /** The calling seat; undefined when the caller is the host or a role. */
  readonly caller: SeatName | undefined;
  /** How the caller is named in a refusal. */
  readonly principal: string;
  /** The caller's live run now, or undefined when it has none. */
  readonly run: DoneEpisode | undefined;
  /** The result that run already recorded, if any. */
  readonly recorded: DoneRecord | undefined;
  /** The run's current work id, if a message set one. */
  readonly currentWork: string | undefined;
  /** The work id a later input without one cleared from the run, if any. */
  readonly clearedWork: string | undefined;
  /** The work id the Done names, if any. */
  readonly askedWork: string | undefined;
  readonly undelivered: UndeliveredWork;
}

function hasUndelivered(work: UndeliveredWork): boolean {
  return work.queued + work.unconfirmed + work.turns > 0;
}

function refuse(refusal: DoneRefusal): DoneDecision {
  return { kind: "refuse", refusal };
}

/** Why the work the Done names is not the run's: a later input cleared it, or the run's work is another. */
function workRefusalOf(facts: DoneFacts): DoneRefusal {
  const { currentWork, askedWork, clearedWork } = facts;
  if (currentWork === undefined && askedWork !== undefined && askedWork === clearedWork) {
    return { kind: "workSuperseded", cleared: askedWork };
  }
  return { kind: "workMismatch", current: currentWork, asked: askedWork };
}

/**
 * Whether a seat's Done closes its run. Only a seat may say it is done, and only of the run its token belongs to.
 * A run that already recorded a Done answers with that receipt and nothing else, whatever the repeat says. A new
 * Done is refused for a pipe or disposable seat, for work other than the run's current work, and while anything
 * sent to the run has not reached it, so a follow-up accepted first is never closed over.
 */
function decideDone(facts: DoneFacts): DoneDecision {
  if (facts.caller === undefined) {
    return refuse({ kind: "notASeat", principal: facts.principal });
  }
  const { run } = facts;
  if (run === undefined) {
    return refuse({ kind: "notRunning", seat: facts.caller });
  }
  if (facts.recorded !== undefined) {
    return { kind: "repeat", record: facts.recorded };
  }
  if (run.isPipe) {
    return refuse({ kind: "pipeSeat", seat: run.seat });
  }
  if (run.isIsolated) {
    return refuse({ kind: "isolatedSeat", seat: run.seat });
  }
  if (facts.currentWork !== facts.askedWork) {
    return refuse(workRefusalOf(facts));
  }
  if (hasUndelivered(facts.undelivered)) {
    return refuse({ kind: "undeliveredWork", work: facts.undelivered });
  }
  return { kind: "accept", run };
}

function quotedOrNone(workId: string | undefined): string {
  if (workId === undefined) {
    return "none";
  }
  return JSON.stringify(workId);
}

/** A refusal as the slugged reason the caller and the journal read. */
function refusalReason(refusal: DoneRefusal): string {
  switch (refusal.kind) {
    case "notASeat":
      return `not-a-seat: ${refusal.principal} has no run to end; seatd done runs inside a seat, with its own token`;
    case "notRunning":
      return `not-running: seat ${refusal.seat} has no live run`;
    case "pipeSeat":
      return `pipe-seat: seat ${refusal.seat} is a pipe seat, whose input belongs to the program that started it`;
    case "isolatedSeat":
      return `isolated-seat: seat ${refusal.seat} is disposable and is stopped through its isolation`;
    case "workMismatch":
      return `work-mismatch: the run's current work is ${quotedOrNone(refusal.current)}; this Done names ${quotedOrNone(refusal.asked)}`;
    case "workSuperseded":
      return `work-superseded: later input without a work id was accepted after work ${JSON.stringify(refusal.cleared)}, so the run has no current work; once that input is delivered, say done without a work id`;
    case "undeliveredWork": {
      const { queued, unconfirmed, turns } = refusal.work;
      return `undelivered-work: ${queued} message(s) queued, ${unconfirmed} typed but not yet confirmed, ${turns} inbox turn(s) not yet taken`;
    }
    default: {
      const unreachable: never = refusal;
      throw new Error(`unhandled done refusal: ${JSON.stringify(unreachable)}`);
    }
  }
}

/** What `result` is answered from: one run of the asked seat, as the stores and the registry hold it now. */
interface RunFacts {
  /** The seat asked about, by the name its process was launched under. */
  readonly seat: SeatName;
  /** The run asked about, or the seat's current or latest run; undefined when none is recorded. */
  readonly episode: EpisodeId | undefined;
  /** The seat the episode store says that run belongs to; undefined when the store has no such run. */
  readonly episodeSeat: SeatName | undefined;
  /** Whether that run is the seat's live run now. */
  readonly isLive: boolean;
  readonly record: DoneRecord | undefined;
  readonly end: RecordedEnd | undefined;
  readonly workId: string | undefined;
  readonly lastRefusal: string | undefined;
}

function unknownRun(facts: RunFacts, reason: string): RunReading {
  return { state: "unknown", seat: facts.seat, episode: facts.episode, reason };
}

/**
 * One run's state, about that run only and never about whoever holds its name now. A recorded Done answers `done`
 * even while the run is still ending. A live run without one is `running`; an ended run is `exited` only with the
 * end the episode store stamped. Anything else is `unknown`, with why.
 */
function readRun(facts: RunFacts): RunReading {
  const { episode } = facts;
  if (episode === undefined) {
    return unknownRun(facts, `no run of seat ${facts.seat} is recorded`);
  }
  if (facts.episodeSeat === undefined) {
    return unknownRun(facts, `no run ${formatSeatId(episode)} is recorded`);
  }
  if (facts.episodeSeat !== facts.seat) {
    return unknownRun(
      facts,
      `run ${formatSeatId(episode)} is not a run of seat ${facts.seat}; it is recorded under seat ${facts.episodeSeat}`,
    );
  }
  if (facts.record !== undefined) {
    return { state: "done", seat: facts.seat, record: facts.record };
  }
  if (facts.isLive) {
    return {
      state: "running",
      seat: facts.seat,
      episode,
      workId: facts.workId,
      lastRefusal: facts.lastRefusal,
    };
  }
  if (facts.end !== undefined) {
    return { state: "exited", seat: facts.seat, episode, end: facts.end };
  }
  return unknownRun(facts, `run ${formatSeatId(episode)} is not live and has no recorded end yet`);
}

export type { DoneFacts, RunFacts };
export { decideDone, readRun, refusalReason };
