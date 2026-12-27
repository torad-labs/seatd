import type { Clock } from "#kernel/clock.port.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { formatSeatId } from "#kernel/seat-id.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { DoneEpisodes } from "./done.port.ts";
import type { DoneRepository } from "./done.repository.ts";

/*
 * The gate a message to a seat passes before it is queued, and what an accepted message does to its run's current
 * work (docs/architecture.md, "A seat's own Done").
 */

/** What the gate reads and writes: the runs' results and work, the seats' live runs, and the time. */
interface DoneMessagesDeps {
  readonly results: DoneRepository;
  readonly runs: Pick<DoneEpisodes, "liveRun">;
  readonly clock: Clock;
}

/** A message about to be queued for a seat, as the Done gate judges it. */
interface MessageAdmission {
  readonly seat: SeatName;
  readonly workId: string | undefined;
  readonly recipientEpisode: EpisodeId | undefined;
}

/** A message the outbox accepted as new: not a repeat of an earlier one's idempotency key. */
interface AcceptedMessage extends MessageAdmission {
  readonly messageId: string;
  /** The key it was accepted under, which answers its receipt to a retry across the seat's runs. */
  readonly idempotencyKey: string | undefined;
  /** Every name the seat answered to when this message was accepted; defaults to `[seat]`. */
  readonly recipients?: readonly SeatName[] | undefined;
}

/**
 * Why a message to a seat is refused before it is queued, or undefined. A run that recorded its Done takes no new
 * message, which would be lost when the run stops. A work id binds only to a running seat, and only to the run the
 * message is for.
 */
function admitMessage(deps: DoneMessagesDeps, message: MessageAdmission): string | undefined {
  const run = deps.runs.liveRun(message.seat);
  if (run !== undefined && deps.results.get(run.episode) !== undefined) {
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

/**
 * The latest message accepted for a run defines its current work: one with a work id makes that work current, and
 * one without clears it. A message pinned to another run changes nothing here, and a message bound once is never
 * bound again, so nothing moves the work back.
 */
function noteMessage(deps: DoneMessagesDeps, sent: AcceptedMessage): void {
  const run = deps.runs.liveRun(sent.seat);
  if (run === undefined || (sent.recipientEpisode !== undefined && sent.recipientEpisode !== run.episode)) {
    return;
  }
  if (sent.idempotencyKey !== undefined) {
    deps.results.recordKey({
      episode: run.episode,
      recipients: sent.recipients ?? [sent.seat],
      idempotencyKey: sent.idempotencyKey,
      messageId: sent.messageId,
    });
  }
  if (sent.workId === undefined) {
    deps.results.clearWork(run.episode);
    return;
  }
  if (deps.results.workOfMessage(sent.messageId) === undefined) {
    const { workId, messageId } = sent;
    deps.results.setWork({ episode: run.episode, workId, messageId, setAt: deps.clock.now() });
  }
}

export type { AcceptedMessage, MessageAdmission };
export { admitMessage, noteMessage };
