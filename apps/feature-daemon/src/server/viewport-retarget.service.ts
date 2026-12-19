import type { GridSize } from "#kernel/grid-size.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { ConnectionContext, SeatStream } from "./connection-context.types.ts";
import { applyPaint, computePaint, type PreparedPaint } from "./viewport-paint.service.ts";

/** One stream's share of a retarget: its repaint at the new crop, computed ahead of the ack. */
interface PreparedRetargetEntry {
  readonly stream: SeatStream;
  readonly repaint: PreparedPaint | undefined;
}

function repaintOf(
  ctx: ConnectionContext,
  stream: SeatStream,
  retarget: { readonly seat: SeatName; readonly viewport: GridSize },
): PreparedPaint | undefined {
  if (ctx.isEnded || ctx.hasReleased || stream.isGone) {
    return undefined;
  }
  // The browser may have reflowed away and back to the same grid while resize was debounced.
  // A fresh paint behind this acknowledgement restores its coordinates even when the digest matches.
  return computePaint(ctx, { stream, seat: retarget.seat, viewport: retarget.viewport, isForced: true });
}

export type PreparedRetarget = readonly PreparedRetargetEntry[];

/** Where a resize moves this connection's viewport streams: the seat they look at and the new crop. */
export interface RetargetRequest {
  readonly seat: SeatName;
  readonly viewport: GridSize;
}

/** The streams to move, with the repaints computed for them. */
export interface RetargetApplication {
  readonly prepared: PreparedRetarget;
  readonly viewport: GridSize;
}

/**
 * Computes each of this connection's viewport streams for the seat at its new crop, without
 * moving any crop yet: the fallible half of a retarget. Streams for another seat, and raw or
 * subscriber streams, are untouched.
 */
export function prepareViewportRetarget(ctx: ConnectionContext, request: RetargetRequest): PreparedRetarget {
  const prepared: PreparedRetargetEntry[] = [];
  for (const stream of ctx.streams) {
    if (stream.streamKind === "seat" && stream.flavor.kind === "viewport" && stream.seat === request.seat) {
      prepared.push({ stream, repaint: repaintOf(ctx, stream, request) });
    }
  }
  return prepared;
}

/**
 * Moves each prepared stream's crop and queues its repaint through the same caps
 * and divergence path as every other paint. Infallible: safe behind the resize's ack.
 */
export function applyViewportRetarget(ctx: ConnectionContext, application: RetargetApplication): void {
  const { prepared, viewport } = application;
  for (const { stream, repaint } of prepared) {
    const { flavor } = stream;
    if (flavor.kind === "viewport") {
      flavor.viewport = viewport;
      if (repaint !== undefined) {
        applyPaint(ctx, { stream, prepared: repaint });
      }
    }
  }
}
