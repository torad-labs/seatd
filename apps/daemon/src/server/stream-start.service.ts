import { WRITE_ENCODINGS } from "@seatd/protocol/capabilities";
import { buildAttachOutputFrame, buildErrorFrame, buildOkFrame } from "@seatd/protocol/frame-builders";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { DeliveryOutcome, SeatEvent } from "#features/events/event.types.ts";
import type { EventReplay } from "#features/events/events.service.ts";
import type { GridSize } from "#kernel/grid-size.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type {
  ActiveStream,
  ConnectionContext,
  SeatStream,
  SeatStreamFlavor,
} from "./connection-context.types.ts";
import type { DispatchOutcome } from "./dispatch-outcome.types.ts";
import { enqueueFrame, enqueueStreamFrames, flush } from "./outbound-queue.service.ts";
import { rawInitialPaint } from "./raw-initial-paint.service.ts";
import { startScopedStreamFlow } from "./scoped-stream-start.service.ts";
import { deliverToStream } from "./stream-delivery.service.ts";
import { removeStream } from "./stream-registry.service.ts";
import { startSilenceWatch } from "./stream-silence.service.ts";
import { applyPaint, computePaint, type PreparedPaint, paintViewport } from "./viewport-paint.service.ts";
import { observerCapFailure } from "./wire-errors.policy.ts";

interface StreamSetup {
  readonly flavor: SeatStreamFlavor;
  readonly canonical: GridSize | undefined;
}

type SeatStreamOutcome = Extract<DispatchOutcome, { readonly kind: "attachStream" | "subscribeStream" }>;

function shouldWatchActivityForEvents(events: readonly string[] | undefined): boolean {
  return (
    events?.some(
      (kind) => kind === "activity" || kind === "idle" || kind === "waiting" || kind === "working",
    ) === true
  );
}

/** The stream a streaming verb's outcome opens: a subscriber, a raw attach or a viewport. */
function setupOf(outcome: SeatStreamOutcome): StreamSetup {
  if (outcome.kind === "subscribeStream") {
    return {
      flavor: {
        kind: "subscriber",
        isExitDetailed: outcome.isExitDetailed,
        shouldWatchActivity:
          outcome.shouldWatchActivity === true || shouldWatchActivityForEvents(outcome.events),
        ...(outcome.events !== undefined && { events: outcome.events }),
      },
      canonical: undefined,
    };
  }
  if (outcome.viewport === undefined) {
    return {
      flavor: { kind: "raw", shouldRestoreInputModes: outcome.shouldRestoreInputModes },
      canonical: undefined,
    };
  }
  return {
    flavor: {
      kind: "viewport",
      viewport: outcome.viewport,
      paintDigest: undefined,
      shouldRestoreInputModes: outcome.shouldRestoreInputModes,
    },
    canonical: outcome.canonical,
  };
}

/**
 * What a new stream is handed of the seat's retained events. History replay is raw-attach-only
 * (Dispatch.kt:1417,1431-1433,1555): subscribers get live notifications, viewports get one
 * current snapshot instead of severable ring bytes. A detailed subscriber is the one exception:
 * it gets the seat's retained exit, and no output (docs/architecture.md section 4).
 */
function replayOf(flavor: SeatStreamFlavor): EventReplay {
  if (flavor.kind === "raw") {
    return "history";
  }
  if (flavor.kind === "subscriber" && flavor.isExitDetailed) {
    return "retainedExit";
  }
  return "none";
}

/**
 * The stream's acknowledgement (Dispatch.kt:1420-1425,1466-1474,1534-1550): a raw attach
 * advertises `{attached,seat,writeEnc}`, a viewport attach adds the grid it looks through and
 * the canonical grid another, larger client may already have grown, a subscribe answers
 * `{subscribed,seat}`.
 */
function streamAck(seat: SeatName, setup: StreamSetup): JsonObject {
  const { flavor, canonical } = setup;
  if (flavor.kind === "subscriber") {
    return {
      subscribed: true,
      seat,
      ...(flavor.events !== undefined && { events: [...flavor.events] }),
    };
  }
  const ack: JsonObject = { attached: true, seat, writeEnc: [...WRITE_ENCODINGS] };
  if (flavor.kind === "viewport") {
    const grown = canonical ?? flavor.viewport;
    return {
      ...ack,
      viewport: {
        cols: flavor.viewport.cols,
        rows: flavor.viewport.rows,
        canonicalCols: grown.cols,
        canonicalRows: grown.rows,
      },
    };
  }
  return ack;
}

function newStream(
  ctx: ConnectionContext,
  named: { readonly seat: SeatName; readonly label: SeatName },
  flavor: SeatStreamFlavor,
): SeatStream {
  const { seat, label } = named;
  const stream: SeatStream = {
    streamKind: "seat",
    shouldReceiveOutput: flavor.kind !== "subscriber",
    shouldWatchActivity: flavor.kind === "subscriber" && flavor.shouldWatchActivity === true,
    ...(flavor.kind === "subscriber" &&
      flavor.events !== undefined && { wantedEvents: new Set<string>(flavor.events) }),
    deliver(event: SeatEvent): DeliveryOutcome {
      // Ack-before-replay (SocketServer.kt:1424-1429,1495-1500): the events service delivers retained
      // history synchronously inside `subscribe`, so hold it locally until the ack has entered the
      // outbound FIFO, then release it in order below.
      if (stream.isHolding) {
        stream.held.push(event);
        return "queued";
      }
      return deliverToStream(ctx, { stream, event });
    },
    seat,
    label,
    flavor,
    decoder: new TextDecoder(),
    subscription: undefined,
    disposeObserver: undefined,
    queuedBytes: 0,
    queuedFrames: 0,
    shouldReportDrain: false,
    shouldResyncPaint: false,
    isDroppingOutput: false,
    isGone: false,
    isHolding: true,
    held: [],
  };
  return stream;
}

/** Subscribes the stream to its seat's events, and answers whether it is registered to go on. */
function subscribeStream(ctx: ConnectionContext, stream: SeatStream): boolean {
  const { seat, flavor } = stream;
  const subscribed = ctx.features.events.subscribe(seat, { observer: stream, replay: replayOf(flavor) });
  if (!subscribed.ok) {
    removeStream(ctx, stream);
    enqueueFrame(ctx, buildErrorFrame(observerCapFailure(stream.label, flavor.kind === "viewport")));
    ctx.steer.feed({ kind: "observerRegistrationFailed" });
    return false;
  }
  stream.subscription = subscribed.value;
  return true;
}

/**
 * Every fallible step of a viewport stream runs before its ack: the initial paint is computed and
 * the revision watch registered here, so a failure answers the attach itself and the ghost cleanup
 * in the verb pump unwatches and unsubscribes what was set up. Nothing can fire the watch in
 * between; this stretch runs to completion. Raw and subscriber streams never watch.
 */
function watchViewport(ctx: ConnectionContext, stream: SeatStream): PreparedPaint | undefined {
  const { seat, flavor } = stream;
  if (flavor.kind !== "viewport") {
    return undefined;
  }
  const initialPaint = computePaint(ctx, { stream, seat, viewport: flavor.viewport, isForced: true });
  // Later revisions repaint memo-checked, so a cursor-only move, a recolor, a mode flip
  // or a synchronized-update flush reaches the client while a no-op turn paints nothing
  // (Dispatch.kt:1494-1496,1521-1524).
  stream.disposeObserver = ctx.features.screens.watchRevision(seat, (): void => {
    if (ctx.isEnded || ctx.hasReleased || stream.isGone) {
      return;
    }
    paintViewport(ctx, { stream, seat, isForced: false });
  });
  return initialPaint;
}

function announceStream(ctx: ConnectionContext, stream: ActiveStream, ack: JsonObject): void {
  ctx.pendingStream = stream;
  enqueueFrame(ctx, buildOkFrame(ack));
  ctx.steer.feed({ kind: "observerRegistered" });
  ctx.pendingStream = undefined;
}

/**
 * Seed only before raw replay: later bytes may begin or finish any terminal sequence. The seed carries the
 * program's mouse tracking, encoding and alternate scroll as it asked for them, so the person's terminal
 * reports the mouse to it exactly as it would with the program running there directly.
 */
function prepareInputModes(ctx: ConnectionContext, stream: SeatStream): string | undefined {
  if (stream.flavor.kind !== "raw" || stream.flavor.shouldRestoreInputModes !== true) {
    return undefined;
  }
  return ctx.features.screens.inputModes(stream.seat);
}

/** Bounded state bypasses observer dropping, so an overflowing replay cannot discard it. */
function sendInputModes(ctx: ConnectionContext, stream: SeatStream, modes: string): void {
  if (!(ctx.isEnded || ctx.hasReleased || stream.isGone)) {
    enqueueFrame(ctx, buildAttachOutputFrame(stream.label, modes));
  }
}

/** Releases what the stream held behind its ack, in order, and stops when the connection ends under it. */
function releaseHeld(ctx: ConnectionContext, stream: SeatStream): void {
  stream.isHolding = false;
  for (const event of stream.held) {
    if (ctx.isEnded || ctx.hasReleased || stream.isGone) {
      break;
    }
    if (deliverToStream(ctx, { stream, event }) === "overflow") {
      // The holding observer answered `queued`, so the events service never saw this overflow
      // and will send no notice. The stream sends the one the live path would, and drops the
      // rest of the held output until its queue drains.
      deliverToStream(ctx, { stream, event: { kind: "diverged", seat: stream.seat } });
    }
  }
}

/** A subscriber that asked to hear when its seat goes silent starts its watch once its ack and replay are queued. */
function watchSilenceAsked(ctx: ConnectionContext, stream: SeatStream, outcome: SeatStreamOutcome): void {
  if (outcome.kind === "subscribeStream" && outcome.silentForMs !== undefined && !stream.isGone) {
    startSilenceWatch(ctx, stream, { silentForMs: outcome.silentForMs });
  }
}

/** The outcome of a verb that opens a stream: an attach, a subscribe, or a scoped subscribe. */
export type StreamOutcome = Extract<
  DispatchOutcome,
  { readonly kind: "attachStream" | "subscribeStream" | "subscribeEventsStream" }
>;

/**
 * Opens the stream a streaming verb asked for and feeds the machine exactly one of
 * `observerRegistered` and `observerRegistrationFailed`: subscribe first, hold what the events
 * service delivers meanwhile, queue the ack, then paint the viewport's snapshot and release the
 * held replay behind it.
 */
export function startStreamFlow(ctx: ConnectionContext, outcome: StreamOutcome): void {
  if (outcome.kind === "subscribeEventsStream") {
    startScopedStreamFlow(ctx, outcome);
    return;
  }
  const setup = setupOf(outcome);
  const label = outcome.label ?? outcome.seat;
  const stream = newStream(ctx, { seat: outcome.seat, label }, setup.flavor);
  ctx.streams.push(stream);
  if (!subscribeStream(ctx, stream)) {
    return;
  }
  let retained: readonly SeatEvent[] = [];
  if (stream.flavor.kind === "raw") {
    retained = [...stream.held];
  }
  const rawInputModes = prepareInputModes(ctx, stream);
  const rawPaint = rawInitialPaint(ctx, { stream, retained, inputModes: rawInputModes });
  if (rawPaint !== undefined) {
    // The prepared paint already contains retained history and its pending parser suffix,
    // with the live decoder seeded for unfinished UTF-8. Only later events stay held.
    stream.held.splice(0, retained.length);
  }
  if (outcome.kind === "attachStream" && outcome.shouldAnswerTerminalQueries === true) {
    stream.disposeObserver = ctx.features.seats.delegateTerminalReplies(stream.seat);
  }
  const initialPaint = watchViewport(ctx, stream);
  let inputModes: string | undefined;
  if (rawPaint === undefined) {
    inputModes = rawInputModes;
  }
  announceStream(ctx, stream, streamAck(label, setup));
  if (rawPaint !== undefined) {
    if (enqueueStreamFrames(ctx, { stream, frames: rawPaint })) {
      flush(ctx);
    }
  } else if (inputModes !== undefined) {
    sendInputModes(ctx, stream, inputModes);
  }
  if (initialPaint !== undefined) {
    // One current snapshot after the ack, independently of retained history
    // (Dispatch.kt:1487-1491,1552-1556).
    applyPaint(ctx, { stream, prepared: initialPaint });
  }
  releaseHeld(ctx, stream);
  watchSilenceAsked(ctx, stream, outcome);
}
