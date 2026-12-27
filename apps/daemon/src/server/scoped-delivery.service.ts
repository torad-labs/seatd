import { buildScopedEventFrame } from "@seatd/protocol/frame-builders";
import type { DeliveryOutcome, ScopedSeatEvent } from "#features/events/event.types.ts";
import { signalNumberOf } from "#features/seats/seat-signal.policy.ts";
import { isSeatVisibleToRealm } from "#kernel/realm.policy.ts";
import type { ConnectionContext, ScopedStream } from "./connection-context.types.ts";
import { enqueueCounted, enqueueUncounted } from "./outbound-queue.service.ts";

/*
 * One scoped event onto one `subscribeEvents` stream: the scope, then the stream's requester filter, then the frame.
 * The kinds filter ran earlier, in the events service, before anything was built for this stream.
 */

interface ScopedMeta {
  readonly seat: string;
  readonly group: string | null;
  readonly pid: number | null;
  readonly io: "pty" | "pipe";
}

function ioOf(isPipe: boolean): "pty" | "pipe" {
  if (isPipe) {
    return "pipe";
  }
  return "pty";
}

/**
 * The seat's display name and scoped metadata. Every scoped event is stamped at fan-out with its launch facts,
 * so this costs one name lookup and no registry read; an event without its stamp (the seat predates this
 * daemon) reads one seat's summary, never the fleet's list. A pipe's child can be replaced in the same
 * generation without a new spawn, so a pipe event's pid is read from the summary, the one-seat row the report
 * replaces updates; PTY generations keep their spawn-time pid.
 */
function scopedMetaOf(ctx: ConnectionContext, event: ScopedSeatEvent): ScopedMeta {
  const displaySeat = ctx.features.seats.nameOf(event.seat);
  if (event.isPipe !== undefined) {
    if (event.isPipe === true && event.kind !== "spawned" && event.kind !== "exit") {
      // The pipe's child may have been replaced since the spawn notice: the summary holds the live pid.
      const summary = ctx.features.seats.summary(event.seat);
      return {
        seat: displaySeat,
        group: event.group ?? null,
        pid: summary?.pid ?? event.pid ?? null,
        io: "pipe",
      };
    }
    return { seat: displaySeat, group: event.group ?? null, pid: event.pid ?? null, io: ioOf(event.isPipe) };
  }
  let exitPid: number | undefined;
  let eventGroup: string | null | undefined;
  if (event.kind === "exit") {
    exitPid = event.exit.pid;
    eventGroup = event.group;
  }
  const summary = ctx.features.seats.summary(event.seat);
  const group = eventGroup ?? summary?.group ?? null;
  const isPipe = summary?.isPipe ?? ctx.features.seats.isPipeSeat(event.seat);
  const pid = event.pid ?? exitPid ?? summary?.pid ?? null;
  return { seat: displaySeat, group, pid, io: ioOf(isPipe) };
}

/** What the daemon assessed, for a subscriber that asked for it: only an activity event says it. */
function assessedOf(
  stream: ScopedStream,
  event: ScopedSeatEvent,
): { readonly assessedActivity?: Extract<ScopedSeatEvent, { readonly kind: "activity" }>["assessed"] } {
  if (event.kind !== "activity" || stream.flavor.filter?.assessed !== true) {
    return {};
  }
  return { assessedActivity: event.assessed };
}

/**
 * Who launched the event's seat: stamped at spawn, null there for a process taken over with no record of who launched
 * it, which no requester matches; for a seat with no stamp, its summary's launch facts. Read only for a subscriber
 * that filters by requester.
 */
function requesterOf(ctx: ConnectionContext, event: ScopedSeatEvent): string | null | undefined {
  if (event.requester !== undefined) {
    return event.requester;
  }
  return ctx.features.seats.summary(event.seat)?.launch?.requester;
}

interface ScopedStreamDelivery {
  readonly stream: ScopedStream;
  readonly event: ScopedSeatEvent;
}

function isExcludedFromStream(
  ctx: ConnectionContext,
  stream: ScopedStream,
  event: ScopedSeatEvent,
  meta: ScopedMeta,
): boolean {
  if (event.kind !== "diverged" && !isSeatVisibleToRealm(ctx.realm, event.seat)) {
    return true;
  }
  if (stream.flavor.scope === "group" && meta.group !== stream.flavor.group) {
    return true;
  }
  const wanted = stream.flavor.filter?.requester;
  return wanted !== undefined && event.kind !== "diverged" && requesterOf(ctx, event) !== wanted;
}

export function deliverScopedToStream(
  ctx: ConnectionContext,
  delivery: ScopedStreamDelivery,
): DeliveryOutcome {
  const { stream, event } = delivery;
  if (ctx.isEnded || ctx.hasReleased || stream.isGone) {
    return "queued";
  }
  const meta = scopedMetaOf(ctx, event);
  if (isExcludedFromStream(ctx, stream, event, meta)) {
    return "queued";
  }
  if (event.kind === "diverged") {
    enqueueUncounted(ctx, {
      stream,
      payload: buildScopedEventFrame({
        kind: "diverged",
        ...meta,
        activity: event.activity,
        seq: event.seq,
      }),
    });
    return "queued";
  }
  if (event.kind === "exit") {
    let signal: number | null = null;
    if (event.exit.signal !== undefined) {
      signal = signalNumberOf(event.exit.signal);
    }
    enqueueUncounted(ctx, {
      stream,
      payload: buildScopedEventFrame({
        kind: "exit",
        ...meta,
        activity: "dead",
        exitCode: event.exit.code ?? null,
        signal,
        seq: event.seq,
      }),
    });
    return "queued";
  }
  if ((event.kind === "output" || event.kind === "activity") && stream.isDroppingOutput) {
    return "queued";
  }
  return enqueueCounted(ctx, {
    stream,
    payload: buildScopedEventFrame({
      kind: event.kind,
      ...meta,
      activity: event.activity,
      seq: event.seq,
      ...assessedOf(stream, event),
    }),
  });
}

export type { ScopedStreamDelivery };
