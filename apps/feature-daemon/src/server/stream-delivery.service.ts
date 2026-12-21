import {
  buildAttachExitFrame,
  buildDetailedExitFrame,
  buildDivergedFrame,
  buildEventFrame,
  buildScopedEventFrame,
} from "@seatd/protocol/frame-builders";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type {
  DeliveryOutcome,
  ScopedSeatEvent,
  SeatEvent,
  SeatExitNotice,
} from "#features/events/event.types.ts";
import { signalNumberOf } from "#features/seats/seat-signal.policy.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type {
  ActiveStream,
  ConnectionContext,
  ScopedStream,
  SeatStream,
  SeatStreamFlavor,
} from "./connection-context.types.ts";
import { destroyForLimit } from "./connection-limit.service.ts";
import { enqueueCounted, enqueueCountedBytes, enqueueUncounted } from "./outbound-queue.service.ts";
import { encodeOutputFrames } from "./output-frames.policy.ts";
import { teardownStream } from "./stream-registry.service.ts";
import { noteStreamOutput } from "./stream-silence.service.ts";
import { paintViewport } from "./viewport-paint.service.ts";

/**
 * The frame an exit ends a stream with. A plain subscriber's is payload-free, a detailed one's adds
 * the end, pid and labels (17-evaluation-layer.md section 4), and an attach carries the exit code
 * and signal number. An attach whose seat's end no one observed, with neither a code nor a signal
 * number to report, ends with the payload-free frame too, which every client reads as a stream that
 * ended with no exit to claim; a 0 there would say the process exited clean.
 */
function exitFrameFor(flavor: SeatStreamFlavor, seat: SeatName, exit: SeatExitNotice): JsonObject {
  if (flavor.kind !== "subscriber") {
    const signal = signalNumberOf(exit.signal);
    if (exit.code === undefined && signal === 0) {
      return buildEventFrame("exit", seat);
    }
    return buildAttachExitFrame({ seat, exitCode: exit.code ?? 0, signal });
  }
  if (!flavor.isExitDetailed) {
    return buildEventFrame("exit", seat);
  }
  return buildDetailedExitFrame({
    seat,
    end: exit.end ?? null,
    pid: exit.pid ?? null,
    labels: exit.labels,
  });
}

/**
 * A subscriber's notification is counted like output, so a subscriber that stops reading diverges
 * and drops its notifications until it drains, and never grows the connection's queue to the cap
 * that destroys it with every stream it carries. The legacy pauses a backed-up subscriber the same
 * way and keeps the connection (`server/SocketServer.kt:1234-1244`).
 */
function deliverOutput(ctx: ConnectionContext, stream: SeatStream, bytes: Uint8Array): DeliveryOutcome {
  if (stream.flavor.kind === "subscriber") {
    noteStreamOutput(ctx, stream);
  }
  if (stream.flavor.kind === "viewport" || stream.isDroppingOutput) {
    return "queued";
  }
  if (stream.flavor.kind === "subscriber") {
    return enqueueCounted(ctx, { stream, payload: buildEventFrame("output", stream.label) });
  }
  const encoded = encodeOutputFrames(stream.label, stream.decoder.decode(bytes, { stream: true }));
  if (!encoded.ok) {
    destroyForLimit(ctx, "frameSize");
    return "queued";
  }
  for (const frame of encoded.value) {
    if (enqueueCountedBytes(ctx, { stream, bytes: frame }) === "overflow") {
      return "overflow";
    }
  }
  return "queued";
}

function deliverHashChange(ctx: ConnectionContext, stream: SeatStream, seat: SeatName): DeliveryOutcome {
  if (stream.flavor.kind === "subscriber") {
    if (stream.isDroppingOutput) {
      return "queued";
    }
    return enqueueCounted(ctx, { stream, payload: buildEventFrame("screen-hash-change", stream.label) });
  }
  if (stream.flavor.kind === "raw") {
    return "queued";
  }
  return paintViewport(ctx, { stream, seat, isForced: false });
}

function deliverExit(ctx: ConnectionContext, stream: SeatStream, exit: SeatExitNotice): "queued" {
  enqueueUncounted(ctx, { stream, payload: exitFrameFor(stream.flavor, stream.label, exit) });
  teardownStream(ctx, stream);
  return "queued";
}

function deliverDiverged(ctx: ConnectionContext, stream: SeatStream, seat: SeatName): "queued" {
  if (stream.flavor.kind === "subscriber") {
    return "queued";
  }
  if (stream.flavor.kind === "raw") {
    enqueueUncounted(ctx, { stream, payload: buildDivergedFrame(stream.label) });
    return "queued";
  }
  // The entry-edge paint is free but never sufficient: the diverged window keeps dropping, so
  // the exit edge in `drainEdges` repaints again once the queue has drained (SocketServer.kt
  // `bufferViewportResync` plus the exit-edge resync in `flushAttachOutput`).
  paintViewport(ctx, { stream, seat, isForced: true });
  stream.shouldReportDrain = true;
  stream.shouldResyncPaint = true;
  return "queued";
}

function hasNothingQueued(stream: ActiveStream): boolean {
  return stream.queuedBytes === 0 && stream.queuedFrames === 0;
}

/** Whether the stream owes its drain report: it diverged, and its queue has emptied. */
function isDrainDue(stream: ActiveStream): boolean {
  return stream.shouldReportDrain && hasNothingQueued(stream);
}

/** The exit-edge resync: one forced repaint, then the drain report unless the repaint is itself still queued. */
function resyncThenReport(ctx: ConnectionContext, stream: SeatStream): void {
  stream.shouldResyncPaint = false;
  stream.shouldReportDrain = false;
  paintViewport(ctx, { stream, seat: stream.seat, isForced: true });
  if (!hasNothingQueued(stream)) {
    stream.shouldReportDrain = true;
    return;
  }
  // The resync was attempted: divergence is over even when the paint itself failed, and
  // the cleared digest lets the next revision repaint. Report without painting again.
  stream.shouldResyncPaint = false;
  stream.shouldReportDrain = false;
  ctx.features.events.observerDrained(stream.seat, stream);
}

function drainStream(ctx: ConnectionContext, stream: ActiveStream): void {
  if (!isDrainDue(stream)) {
    return;
  }
  if (stream.streamKind === "scoped") {
    stream.shouldReportDrain = false;
    stream.isDroppingOutput = false;
    ctx.features.events.scopedObserverDrained(stream);
    return;
  }
  if (stream.flavor.kind === "viewport" && stream.shouldResyncPaint) {
    resyncThenReport(ctx, stream);
    return;
  }
  stream.shouldReportDrain = false;
  stream.isDroppingOutput = false;
  ctx.features.events.observerDrained(stream.seat, stream);
}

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

/** An event for one stream, as the events service or the stream's own held replay hands it over. */
export interface StreamDelivery {
  readonly stream: SeatStream;
  readonly event: SeatEvent;
}

export interface ScopedStreamDelivery {
  readonly stream: ScopedStream;
  readonly event: ScopedSeatEvent;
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
  if (stream.flavor.scope === "group" && meta.group !== stream.flavor.group) {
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
    }),
  });
}

export function deliverToStream(ctx: ConnectionContext, delivery: StreamDelivery): DeliveryOutcome {
  const { stream, event } = delivery;
  switch (event.kind) {
    case "output":
      return deliverOutput(ctx, stream, event.bytes);
    case "screenHashChange":
      return deliverHashChange(ctx, stream, event.seat);
    case "exit":
      return deliverExit(ctx, stream, event.exit);
    case "diverged":
      return deliverDiverged(ctx, stream, event.seat);
    default: {
      const unreachable: never = event;
      throw new Error(`unreachable seat event ${JSON.stringify(unreachable)}`);
    }
  }
}

/**
 * The transport takes bytes again. An observer whose queue emptied after the flush gets one
 * viewport repaint when it diverged (the exit-edge resync; legacy SocketServer.kt:1394-1421),
 * then the drain report that streams output again.
 *
 * Reentrancy: the repaint enqueues and flushes synchronously, which ends back here. The guard
 * drops the nested call, and both flags clear before the paint so it cannot repaint itself.
 * A repaint still queued behind a blocked transport keeps the drain report armed without
 * another paint: the queued paint IS the resync, so the next edge only reports.
 */
export function drainEdges(ctx: ConnectionContext): void {
  if (ctx.isDrainingEdges) {
    return;
  }
  ctx.isDrainingEdges = true;
  try {
    for (const stream of [...ctx.streams]) {
      drainStream(ctx, stream);
    }
  } finally {
    ctx.isDrainingEdges = false;
  }
}
