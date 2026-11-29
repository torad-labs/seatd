import { buildEventFrame } from "@seatd/protocol/frame-builders";
import { MAX_OBSERVER_QUEUE_BYTES, MAX_OBSERVER_QUEUE_FRAMES } from "@seatd/protocol/limits";
import type { DeliveryOutcome } from "#features/events/event.types.ts";
import type { GridSize } from "#kernel/grid-size.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { ActiveStream, ConnectionContext } from "./connection-context.types.ts";
import { enqueueStreamFrames, enqueueUncounted, flush } from "./outbound-queue.service.ts";
import { encodeOutputFrames } from "./output-frames.policy.ts";
import { teardownStream } from "./stream-registry.service.ts";

const FOCUS_ON = "\u001b[?1004h";
const FOCUS_OFF = "\u001b[?1004l";

/** Repeated DECSET1004 asks real terminals to report focus again, even when the mode stayed enabled. */
function projectFocus(
  bytes: string,
  options: { readonly isDesired: boolean; readonly isPreviousFocusReporting: boolean | undefined },
): string {
  const withoutFocus = bytes.replaceAll(FOCUS_OFF, "").replaceAll(FOCUS_ON, "");
  if (options.isDesired === options.isPreviousFocusReporting) {
    return withoutFocus;
  }
  if (options.isDesired) {
    return withoutFocus + FOCUS_ON;
  }
  return withoutFocus + FOCUS_OFF;
}

function totalBytes(frames: readonly Uint8Array[]): number {
  let total = 0;
  for (const frame of frames) {
    total += frame.byteLength;
  }
  return total;
}

/** Logs why, sends the payload-free stream-end frame, and ends the viewport stream. */
function endViewportStream(
  ctx: ConnectionContext,
  stream: ActiveStream,
  cause: { readonly message: string; readonly fields: Readonly<Record<string, unknown>> },
): void {
  ctx.logger.error(cause.message, cause.fields);
  enqueueUncounted(ctx, { stream, payload: buildEventFrame("exit", stream.label) });
  teardownStream(ctx, stream);
}

/**
 * A viewport paint computed but not yet queued. Computing is the fallible half (the screen
 * feature may throw); applying only moves the memo and queues bytes. Stream setup and a
 * viewport resize compute every paint before their acknowledgement, so a paint failure answers
 * that request itself instead of landing after its reply (09-wire-protocol.md:175-178: one
 * request, one reply, in order).
 */
export type PreparedPaint =
  | {
      readonly kind: "frames";
      readonly frames: readonly Uint8Array[];
      readonly byteLength: number;
      readonly digest: number;
      readonly isFocusReporting: boolean | undefined;
    }
  | { readonly kind: "skip" }
  | { readonly kind: "unavailable" }
  /** A paint larger than the observer caps, which no drain could ever make room for. */
  | { readonly kind: "tooLarge"; readonly byteLength: number };

/** A paint to compute: the stream it is for, the seat's screen, the crop to paint, and whether to skip the memo. */
export interface PaintRequest {
  readonly stream: ActiveStream;
  readonly seat: SeatName;
  readonly viewport: GridSize;
  readonly isForced: boolean;
}

/** A prepared paint and the stream to queue it on. */
export interface Painting {
  readonly stream: ActiveStream;
  readonly prepared: PreparedPaint;
}

/** A fresh paint at the stream's own crop. */
export interface RepaintRequest {
  readonly stream: ActiveStream;
  readonly seat: SeatName;
  readonly isForced: boolean;
}

export function computePaint(ctx: ConnectionContext, request: PaintRequest): PreparedPaint {
  const { stream, seat, viewport, isForced } = request;
  const { flavor } = stream;
  if (flavor.kind !== "viewport") {
    return { kind: "skip" };
  }
  const shouldRestoreInputModes = flavor.shouldRestoreInputModes === true;
  const painted = ctx.features.screens.paint(seat, viewport, { shouldRestoreInputModes });
  if (!painted.ok) {
    return { kind: "unavailable" };
  }
  if (!isForced && painted.value.digest === flavor.paintDigest) {
    return { kind: "skip" };
  }
  // A dense screen paints one SGR per style run, so its paint can pass one frame: it streams
  // across output frames, queued whole or not at all.
  const { isFocusReporting } = painted.value;
  let { bytes } = painted.value;
  let queuedFocus: boolean | undefined;
  if (shouldRestoreInputModes) {
    bytes = projectFocus(bytes, {
      isDesired: isFocusReporting,
      isPreviousFocusReporting: flavor.isFocusReporting,
    });
    queuedFocus = isFocusReporting;
  }
  const encoded = encodeOutputFrames(stream.label, bytes, {
    viewportInput: painted.value.viewportInput,
  });
  if (!encoded.ok) {
    return { kind: "tooLarge", byteLength: encoded.error.byteLength };
  }
  const byteLength = totalBytes(encoded.value);
  if (byteLength > MAX_OBSERVER_QUEUE_BYTES || encoded.value.length > MAX_OBSERVER_QUEUE_FRAMES) {
    return { kind: "tooLarge", byteLength };
  }
  return {
    kind: "frames",
    frames: encoded.value,
    byteLength,
    digest: painted.value.digest,
    isFocusReporting: queuedFocus,
  };
}

export function applyPaint(ctx: ConnectionContext, painting: Painting): DeliveryOutcome {
  const { stream, prepared } = painting;
  const { flavor } = stream;
  if (flavor.kind !== "viewport" || prepared.kind === "skip") {
    return "queued";
  }
  if (prepared.kind === "unavailable") {
    flavor.paintDigest = undefined;
    return "queued";
  }
  if (prepared.kind === "tooLarge") {
    // Never dropped in silence: the client hears its stream end, as it does for a failed paint,
    // instead of looking at a screen that stopped moving.
    endViewportStream(ctx, stream, {
      message: "viewport paint exceeds the observer queue; stream dropped",
      fields: {
        seat: stream.seat,
        byteLength: prepared.byteLength,
        maxByteLength: MAX_OBSERVER_QUEUE_BYTES,
      },
    });
    return "queued";
  }
  if (
    stream.queuedBytes + prepared.byteLength > MAX_OBSERVER_QUEUE_BYTES ||
    stream.queuedFrames + prepared.frames.length > MAX_OBSERVER_QUEUE_FRAMES
  ) {
    flavor.paintDigest = undefined;
    stream.shouldReportDrain = true;
    stream.shouldResyncPaint = true;
    return "overflow";
  }
  if (enqueueStreamFrames(ctx, { stream, frames: prepared.frames })) {
    flavor.paintDigest = prepared.digest;
    if (prepared.isFocusReporting !== undefined) {
      flavor.isFocusReporting = prepared.isFocusReporting;
    }
    flush(ctx);
  }
  return "queued";
}

/**
 * One fresh paint for a viewport observer: forced on the initial snapshot and both diverged
 * edges, memo-checked on hash and revision notifications so a turn that changed nothing
 * paints nothing. The digest memo skips an unchanged screen, and a drop forgets the memo so
 * the next change repaints. A paint that does not fit behind what the stream has queued is
 * skipped and repainted at the drain, never destroys. A paint that throws, or one larger than
 * the observer caps themselves, costs this stream its registration, never the connection or
 * the request currently being answered: these paints run behind replies already committed,
 * where a second reply would corrupt the request order.
 *
 * The client is told its stream ended, so it ends instead of freezing over a screen that no
 * longer moves while its keys still reach the seat. The legacy has no such end: it logged a
 * failed paint and kept the listener (`events/SeatAttach.kt:902-911`). The end is the stream-end
 * frame protocol 1 already has, the payload-free `exit` a subscriber gets: it names no exit code
 * or signal, because the seat did not exit.
 */
export function paintViewport(ctx: ConnectionContext, request: RepaintRequest): DeliveryOutcome {
  const { stream, seat, isForced } = request;
  const { flavor } = stream;
  if (flavor.kind !== "viewport") {
    return "queued";
  }
  try {
    const prepared = computePaint(ctx, { stream, seat, viewport: flavor.viewport, isForced });
    return applyPaint(ctx, { stream, prepared });
  } catch (error) {
    endViewportStream(ctx, stream, {
      message: "viewport paint failed; stream dropped",
      fields: { seat, error },
    });
    // `overflow` means "too far behind to take more" and makes the events service send this
    // observer a `diverged` notice. The registration is already gone, so there is nobody left
    // to diverge: answering it would paint the dropped stream a second time.
    return "queued";
  }
}
