import {
  buildAttachExitFrame,
  buildDetailedExitFrame,
  buildDivergedFrame,
  buildEventFrame,
} from "@seatd/protocol/frame-builders";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { DeliveryOutcome, SeatEvent, SeatExitNotice } from "#features/events/event.types.ts";
import { signalNumberOf } from "#features/seats/seat-signal-number.service.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type {
  ActiveStream,
  ConnectionContext,
  SeatStream,
  SeatStreamFlavor,
} from "./connection-context.types.ts";
import { destroyForLimit } from "./connection-limit.service.ts";
import { enqueueCounted, enqueueCountedBytes, enqueueUncounted } from "./outbound-queue.service.ts";
import { encodeOutputFrames } from "./output-frames.policy.ts";
import { teardownStream } from "./stream-registry.service.ts";
import { paintViewport } from "./viewport-paint.service.ts";

/**
 * The frame an exit ends a stream with. A plain subscriber's is payload-free, a detailed one's adds
 * the end, pid and labels (docs/architecture.md section 4), and an attach carries the exit code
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
 * that destroys it with every stream it carries.
 */
function deliverOutput(ctx: ConnectionContext, stream: SeatStream, bytes: Uint8Array): DeliveryOutcome {
  if (stream.flavor.kind === "viewport" || stream.isDroppingOutput) {
    return "queued";
  }
  if (stream.flavor.kind === "subscriber") {
    return enqueueCounted(ctx, { stream, payload: buildEventFrame("output", stream.label) });
  }
  const encoded = encodeOutputFrames(stream.label, stream.decoder.decode(bytes, { stream: true }));
  if (!encoded.ok) {
    destroyForLimit(ctx);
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

function shouldSendExitFrame(stream: SeatStream): boolean {
  const wanted = stream.wantedEvents;
  return wanted === undefined || wanted.has("exit") || wanted.has("exited") || wanted.has("dead");
}

function deliverActivity(
  ctx: ConnectionContext,
  stream: SeatStream,
  event: Extract<SeatEvent, { readonly kind: "activity" }>,
): DeliveryOutcome {
  const frame = buildEventFrame("activity", stream.label);
  let payload: JsonObject = frame;
  if (stream.wantedEvents !== undefined) {
    payload = { ...frame, activity: event.activity };
  }
  return enqueueCounted(ctx, { stream, payload });
}

function deliverExit(ctx: ConnectionContext, stream: SeatStream, exit: SeatExitNotice): "queued" {
  if (shouldSendExitFrame(stream)) {
    enqueueUncounted(ctx, { stream, payload: exitFrameFor(stream.flavor, stream.label, exit) });
  }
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

/** An event for one stream, as the events service or the stream's own held replay hands it over. */
export interface StreamDelivery {
  readonly stream: SeatStream;
  readonly event: SeatEvent;
}

export function deliverToStream(ctx: ConnectionContext, delivery: StreamDelivery): DeliveryOutcome {
  const { stream, event } = delivery;
  switch (event.kind) {
    case "output":
      return deliverOutput(ctx, stream, event.bytes);
    case "activity":
      return deliverActivity(ctx, stream, event);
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
