import type { DoneEpisodes, StoredEpisode } from "#features/done/done.port.ts";
import type { DoneRepository } from "#features/done/done.repository.ts";
import { createDoneService, type DoneService } from "#features/done/done.service.ts";
import type { DoneEpisode, UndeliveredWork } from "#features/done/done.types.ts";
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

function storedRunOf(
  episodes: Pick<EpisodeRepository, "get">,
  episode: EpisodeId,
): StoredEpisode | undefined {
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
    logger.info("a run that recorded its Done was not stopped", {
      seat: run.seat,
      episode: formatSeatId(run.episode),
      why: stopped.error.kind,
    });
  }
}

/** Every name a seat answers to: its launch name, and the one it was renamed to while its process runs. */
function namesOf(seats: Pick<ServerSeats, "nameOf">, seat: SeatName): readonly SeatName[] {
  return [...new Set([seat, seats.nameOf(seat)])];
}

function doneRunsOf(parts: SeatDoneParts, seats: ServerSeats): DoneEpisodes {
  return {
    liveRun: (name: SeatName): DoneEpisode | undefined => {
      const seat = seats.seatOf(name);
      const episode = seats.liveRun(seat);
      if (episode === undefined) {
        return undefined;
      }
      return { seat, episode, isPipe: seats.isPipeSeat(seat), isIsolated: seats.isIsolated?.(seat) === true };
    },
    nameOf: (seat: SeatName): SeatName => seats.nameOf(seat),
    undeliveredTo: (run: DoneEpisode, finishing: string | undefined): UndeliveredWork =>
      undeliveredOf({
        // A message is addressed by any name the seat answers to, and reaches its one run by each.
        deliveries: namesOf(seats, run.seat).flatMap((name) => parts.deliveries.listForRecipient(name)),
        turns: namesOf(seats, run.seat).flatMap((name) => parts.turnInbox.openOf(name)),
        episode: run.episode,
        runStartedAt: parts.episodes.get(run.episode)?.startedAt,
        isWorkInHand: (messageId: string): boolean =>
          finishing !== undefined && parts.results.workOfMessage(messageId) === finishing,
      }),
    stop: (run: DoneEpisode): Promise<void> => stopRun(seats, run, parts.logger),
    storedRun: (episode: EpisodeId): StoredEpisode | undefined => storedRunOf(parts.episodes, episode),
    latestRun: (seat: SeatName): EpisodeId | undefined => parts.episodes.latestOf(seat)?.id,
  };
}

/** What the Done gate reads besides the Done service: the seats' live runs, the outbox and the episodes. */
interface MessageGate {
  readonly inner: ServerMessaging;
  readonly done: DoneService;
  readonly seats: Pick<ServerSeats, "liveRun" | "seatOf" | "nameOf">;
  readonly parts: Pick<SeatDoneParts, "deliveries" | "results">;
}

/**
 * The address a message is queued under. One with a work id is pinned to the seat's live run, so it reaches only the
 * run whose current work it becomes, never a later run under the name that was not asked for it.
 */
function addressedOf(
  gate: MessageGate,
  seat: SeatName,
  request: SendMessageRequest & WorkBoundSend,
): SendMessageRequest {
  if (request.workId === undefined || request.recipientEpisode !== undefined) {
    return request;
  }
  const live = gate.seats.liveRun(gate.seats.seatOf(seat));
  if (live === undefined) {
    return request;
  }
  return { ...request, recipientEpisode: live, ...(request.isManaged !== true && { isNamedKey: true }) };
}

/**
 * The address under which the outbox already accepted this message's idempotency key, or undefined for a message it
 * has not seen. Managed and explicitly pinned (`seat_N`) keys stay scoped to their episode. A name-addressed caller
 * key spans the seat's runs whether or not the first message or the retry carried a work id, and is matched under
 * every name the seat answers to (its launch key and its current renamed name), answering with the stored row's own
 * recipient and episode so the outbox returns that receipt instead of queuing a duplicate.
 */
function repeatOf(
  gate: MessageGate,
  seat: SeatName,
  request: SendMessageRequest & WorkBoundSend,
  addressed: SendMessageRequest & WorkBoundSend,
): SendMessageRequest | undefined {
  const key = addressed.idempotencyKey;
  if (key === undefined) {
    return undefined;
  }
  if (request.isManaged === true || request.recipientEpisode !== undefined) {
    if (gate.parts.deliveries.findByIdempotency(seat, key, addressed) === undefined) {
      return undefined;
    }
    return addressed;
  }
  const names = namesOf(gate.seats, seat);
  for (const name of names) {
    const keyed = gate.parts.results.messageOfKey({ recipient: name, idempotencyKey: key });
    if (keyed !== undefined) {
      const first = gate.parts.deliveries.get(keyed);
      if (first !== undefined) {
        return {
          ...addressed,
          recipient: first.recipient,
          recipientEpisode: first.recipientEpisode,
          isNamedKey: first.isNamedKey,
        };
      }
    }
  }
  for (const name of names) {
    const first = gate.parts.deliveries.findByIdempotency(name, key);
    if (first !== undefined) {
      return {
        ...addressed,
        recipient: first.recipient,
        recipientEpisode: first.recipientEpisode,
        isNamedKey: first.isNamedKey,
      };
    }
  }
  return undefined;
}

/**
 * One message through the Done gate. A repeat of an accepted message answers its receipt again, also while the seat
 * is closing, and moves no work. A new one is judged, queued, and moves its run's current work, all in one
 * transaction, so a Done in the next dispatch step sees the message and its work or neither.
 */
function gatedSend(
  gate: MessageGate,
  seat: SeatName,
  request: SendMessageRequest & WorkBoundSend,
): Result<SendReceipt, SendFailure> {
  const addressed = addressedOf(gate, seat, request);
  const repeat = repeatOf(gate, seat, request, addressed);
  if (repeat !== undefined) {
    return gate.inner.sendMessage(repeat);
  }
  const { workId } = request;
  const refusal = gate.done.admitMessage({ seat, workId, recipientEpisode: request.recipientEpisode });
  if (refusal !== undefined) {
    return err({ kind: "refused", reason: refusal });
  }
  let prior: ReturnType<SeatDoneParts["deliveries"]["findByIdempotency"]>;
  if (addressed.idempotencyKey !== undefined) {
    prior = gate.parts.deliveries.findByIdempotency(seat, addressed.idempotencyKey, addressed);
  }
  const sent = gate.inner.sendMessage(addressed);
  if (sent.ok && prior === undefined) {
    const { messageId } = sent.value;
    const { recipientEpisode } = addressed;
    let idempotencyKey: string | undefined;
    let recipients: readonly SeatName[] | undefined;
    if (request.recipientEpisode === undefined && request.isManaged !== true) {
      ({ idempotencyKey } = addressed);
      recipients = namesOf(gate.seats, seat);
    }
    gate.done.noteMessage({ seat, workId, recipientEpisode, messageId, idempotencyKey, recipients });
  }
  return sent;
}

function gatedMessaging(gate: MessageGate): ServerMessaging {
  const { inner } = gate;
  return {
    waitDelivery: inner.waitDelivery,
    waitReasonOf: inner.waitReasonOf,
    withdraw: inner.withdraw,
    deliveryStatus: (messageId: string): ReturnType<ServerMessaging["deliveryStatus"]> =>
      inner.deliveryStatus(messageId),
    sendMessage: (request: SendMessageRequest & WorkBoundSend): Result<SendReceipt, SendFailure> => {
      const seat = parseSeatName(request.recipient);
      if (!seat.ok) {
        return inner.sendMessage(request);
      }
      return gate.parts.deliveries.transaction(() => gatedSend(gate, seat.value, request));
    },
  };
}

/** What the Done gate is built over besides the seats: the stores it reads and writes, the journal and the log. */
export interface SeatDoneParts {
  readonly results: DoneRepository;
  readonly deliveries: Pick<
    DeliveryRepository,
    "listForRecipient" | "transaction" | "findByIdempotency" | "get"
  >;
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
 * Whether the seat's newest run recorded its Done. No recovery brings such a run back: it ended its work, and a restart
 * from the seat's declaration would never say Done again.
 */
export function hasRecordedDone(
  stores: {
    readonly results: Pick<DoneRepository, "get">;
    readonly episodes: Pick<EpisodeRepository, "latestOf">;
  },
  seat: SeatName,
): boolean {
  const newest = stores.episodes.latestOf(seat);
  return newest !== undefined && stores.results.get(newest.id) !== undefined;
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
  return { done, messaging: gatedMessaging({ inner: over.messaging, done, seats: over.seats, parts }) };
}
