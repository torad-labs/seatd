import type { DoneRuns, StoredRun } from "#features/done/done.port.ts";
import type { DoneRepository } from "#features/done/done.repository.ts";
import { createDoneService, type DoneService } from "#features/done/done.service.ts";
import type { DoneRun, UndeliveredWork } from "#features/done/done.types.ts";
import type { DeliveryRepository } from "#features/messaging/delivery.repository.ts";
import type { SendFailure, SendReceipt, WorkBoundSend } from "#features/messaging/delivery.types.ts";
import type { SendMessageRequest } from "#features/messaging/messaging.service.ts";
import type { TurnInboxRepository } from "#features/messaging/turn-inbox.repository.ts";
import { undeliveredOf } from "#features/messaging/undelivered.policy.ts";
import type { EpisodeRepository } from "#features/seats/episode.repository.ts";
import type { SeatService } from "#features/seats/seat.service.ts";
import type { Clock } from "#kernel/clock.port.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import type { JournalRepository } from "#kernel/journal.repository.ts";
import type { Logger } from "#kernel/logger.port.ts";
import { err, type Result } from "#kernel/result.ts";
import { formatSeatId } from "#kernel/seat-id.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { ServerMessaging, ServerSeats } from "#server/feature-ports.port.ts";

/*
 * A seat's own Done, joined to the seats, the outbox and the turn inbox it reads, and the gate every message to a
 * seat passes first (docs/architecture.md, "A seat's own Done").
 */

function storedRunOf(episodes: Pick<EpisodeRepository, "get">, episode: EpisodeId): StoredRun | undefined {
  const stored = episodes.get(episode);
  if (stored === undefined) {
    return undefined;
  }
  const { terminal } = stored;
  if (terminal === undefined) {
    return { seat: stored.seat, end: undefined };
  }
  return {
    seat: stored.seat,
    end: {
      reason: terminal.reason,
      at: terminal.at,
      exitCode: terminal.exit?.code,
      signal: terminal.exit?.signal,
    },
  };
}

/** One run of one seat: what the stop compares against the seat's live run before it stops anything. */
interface RunOfSeat {
  readonly seat: SeatName;
  readonly episode: EpisodeId;
}

/** Stops the run through the seat's ordinary stop, only while it is still the seat's live run. */
async function stopRun(
  seats: Pick<SeatService, "liveRun" | "kill">,
  run: RunOfSeat,
  logger: Logger,
): Promise<void> {
  if (seats.liveRun(run.seat) !== run.episode) {
    return;
  }
  // The check above and the kill's own dispatch run in one turn: the kill is issued before anything can start a
  // later run under the name.
  const stopped = await seats.kill(run.seat);
  if (!stopped.ok) {
    logger.info("a run that recorded its Done was gone before its stop", {
      seat: run.seat,
      episode: formatSeatId(run.episode),
    });
  }
}

function doneRunsOf(parts: SeatDoneParts, seats: ServerSeats): DoneRuns {
  return {
    liveRun: (seat: SeatName): DoneRun | undefined => {
      const episode = seats.liveRun(seat);
      if (episode === undefined) {
        return undefined;
      }
      return { seat, episode, isPipe: seats.isPipeSeat(seat), isIsolated: seats.isIsolated?.(seat) === true };
    },
    undeliveredTo: (run: DoneRun, finishing: string | undefined): UndeliveredWork =>
      undeliveredOf({
        deliveries: parts.deliveries.listForRecipient(run.seat),
        turns: parts.turnInbox.openOf(run.seat),
        episode: run.episode,
        isWorkInHand: (messageId: string): boolean =>
          finishing !== undefined && parts.results.workOfMessage(messageId) === finishing,
      }),
    stop: (run: DoneRun): Promise<void> => stopRun(seats, run, parts.logger),
    storedRun: (episode: EpisodeId): StoredRun | undefined => storedRunOf(parts.episodes, episode),
    latestRun: (seat: SeatName): EpisodeId | undefined => parts.episodes.latestOf(seat)?.id,
  };
}

/**
 * Every message passes the Done gate before it is queued. One with a work id is queued and bound in one
 * transaction, so a Done in the next dispatch step sees both or neither.
 */
function gatedMessaging(
  inner: ServerMessaging,
  gate: { readonly done: DoneService; readonly deliveries: Pick<DeliveryRepository, "transaction"> },
): ServerMessaging {
  const { done, deliveries } = gate;
  return {
    deliveryStatus: (messageId: string): ReturnType<ServerMessaging["deliveryStatus"]> =>
      inner.deliveryStatus(messageId),
    sendMessage: (request: SendMessageRequest & WorkBoundSend): Result<SendReceipt, SendFailure> => {
      const seat = parseSeatName(request.recipient);
      if (!seat.ok) {
        return inner.sendMessage(request);
      }
      const { workId } = request;
      const refusal = done.admitMessage({
        seat: seat.value,
        workId,
        recipientEpisode: request.recipientEpisode,
      });
      if (refusal !== undefined) {
        return err({ kind: "refused", reason: refusal });
      }
      if (workId === undefined) {
        return inner.sendMessage(request);
      }
      return deliveries.transaction(() => {
        const sent = inner.sendMessage(request);
        if (sent.ok) {
          done.bindWork(seat.value, { workId, messageId: sent.value.messageId });
        }
        return sent;
      });
    },
  };
}

/** What the Done gate is built over besides the seats: the stores it reads and writes, the journal and the log. */
export interface SeatDoneParts {
  readonly results: DoneRepository;
  readonly deliveries: Pick<DeliveryRepository, "listForRecipient" | "transaction">;
  readonly turnInbox: Pick<TurnInboxRepository, "openOf">;
  readonly episodes: Pick<EpisodeRepository, "get" | "latestOf">;
  readonly journal: JournalRepository;
  readonly logger: Logger;
}

/**
 * Stops each run taken over from the terminal holder that had already recorded its Done. The daemon that recorded
 * it ended before the run's stop was issued; the seat has stopped working and will not say Done again. The stop is
 * the one a Done issues: only while the run is still the seat's live run.
 */
export function finishRecordedDone(
  parts: Pick<SeatDoneParts, "results" | "logger">,
  over: { readonly seats: Pick<SeatService, "liveRun" | "kill">; readonly adopted: readonly RunOfSeat[] },
): void {
  const finished = over.adopted.filter((run) => parts.results.get(run.episode) !== undefined);
  for (const run of finished) {
    parts.logger.info("stopping a run taken over with its Done recorded", {
      seat: run.seat,
      episode: formatSeatId(run.episode),
    });
    stopRun(over.seats, run, parts.logger).catch((error: unknown) => {
      parts.logger.warn("the stop of a run taken over with its Done recorded failed", {
        seat: run.seat,
        episode: formatSeatId(run.episode),
        error: String(error),
      });
    });
  }
}

/**
 * The Done service and the messaging the server takes, gated by it. Without parts the daemon records no Done, and
 * its messaging is the outbox's own.
 */
export function seatDoneOf(
  parts: SeatDoneParts | undefined,
  over: { readonly seats: ServerSeats; readonly messaging: ServerMessaging; readonly clock: Clock },
): { readonly messaging: ServerMessaging; readonly done?: DoneService } {
  if (parts === undefined) {
    return { messaging: over.messaging };
  }
  const done = createDoneService({
    results: parts.results,
    runs: doneRunsOf(parts, over.seats),
    journal: parts.journal,
    clock: over.clock,
    logger: parts.logger,
  });
  return { done, messaging: gatedMessaging(over.messaging, { done, deliveries: parts.deliveries }) };
}
