import { buildErrorFrame, buildOkFrame } from "@seatd/protocol/frame-builders";
import { encodeFrame } from "@seatd/protocol/frame-codec";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import {
  MAX_OBSERVER_QUEUE_BYTES,
  MAX_OBSERVER_QUEUE_FRAMES,
  MAX_OUTBOUND_BUFFER_BYTES,
} from "@seatd/protocol/limits";
import type { DeliveryOutcome } from "#features/events/event.types.ts";
import type { HandedReply, ReplyHandover } from "#kernel/reply-handover.ts";
import type { ActiveStream, ConnectionContext, OutboundEntry } from "./connection-context.types.ts";
import { destroyForLimit } from "./connection-limit.service.ts";
import { replyTooLargeFailure } from "./wire-errors.policy.ts";

/** What offering the head of the queue to the transport came to. */
type WriteStep = "sent" | "partial" | "refused" | "threw";

/** How a pass over the queue ended: the socket threw, some bytes went out, or none did. */
type FlushResult = "threw" | "wrote" | "idle";

/**
 * Queues one frame and flushes. A frame that carries a handover and is not queued, because the connection is
 * released or the frame would overflow its buffer, returns the handover at once; a queued one leaves it with its
 * entry, which delivers it when the frame is written whole or returns it when the connection is released first.
 */
function enqueueBytes(
  ctx: ConnectionContext,
  bytes: Uint8Array,
  carried: {
    readonly owner: ActiveStream | undefined;
    readonly handover?: ReplyHandover | undefined;
    readonly uncounted?: true | undefined;
  },
): void {
  const { owner, handover, uncounted } = carried;
  // A released connection already returned what its queue held, so a handover queued now would never settle.
  if ((ctx.isEnded || handover !== undefined) && ctx.hasReleased) {
    handover?.returned();
    return;
  }
  if (ctx.outboundBytes + bytes.byteLength > MAX_OUTBOUND_BUFFER_BYTES) {
    handover?.returned();
    destroyForLimit(ctx);
    return;
  }
  ctx.outbound.push({ bytes, offset: 0, owner, handover, uncounted });
  ctx.outboundBytes += bytes.byteLength;
  if (owner !== undefined) {
    owner.queuedBytes += bytes.byteLength;
    owner.queuedFrames += 1;
  }
  flush(ctx);
}

/**
 * Drops this stream's wholly unsent output. A frame the transport already started taking
 * keeps its prefix on the wire (`socket-listener.port.ts:13-18`), so dropping its remainder
 * would corrupt framing for everything after it: a started frame stays queued and finishes first,
 * and only fully unsent bytes and frames leave the counters.
 * Scoped exit and diverged notices stay: a subscriber that is behind still hears that the seat
 * ended or that its view diverged before the fresh output resumes.
 */
function dropOwnQueued(ctx: ConnectionContext, stream: ActiveStream): void {
  let kept = 0;
  for (const entry of ctx.outbound) {
    if (entry.owner === stream && entry.offset === 0 && entry.uncounted !== true) {
      ctx.outboundBytes -= entry.bytes.byteLength;
      stream.queuedBytes -= entry.bytes.byteLength;
      stream.queuedFrames -= 1;
    } else {
      ctx.outbound[kept] = entry;
      kept += 1;
    }
  }
  ctx.outbound.length = kept;
}

/** Offers the head of the queue to the transport, and takes it off the queue once it is all out. */
function writeHead(ctx: ConnectionContext, head: OutboundEntry): WriteStep {
  let taken = 0;
  try {
    taken = ctx.transport.write(head.bytes.subarray(head.offset));
  } catch (error) {
    ctx.logger.warn("connection outbound write threw; closing transport", { error });
    return "threw";
  }
  if (taken <= 0) {
    return "refused";
  }
  head.offset += taken;
  if (head.offset < head.bytes.length) {
    return "partial";
  }
  ctx.outbound.shift();
  ctx.outboundBytes -= head.bytes.byteLength;
  if (head.owner !== undefined) {
    head.owner.queuedBytes -= head.bytes.byteLength;
    head.owner.queuedFrames -= 1;
  }
  const { handover } = head;
  head.handover = undefined;
  handover?.delivered();
  return "sent";
}

function writeQueued(ctx: ConnectionContext): FlushResult {
  let hasWritten = false;
  let [head] = ctx.outbound;
  while (head !== undefined) {
    const step = writeHead(ctx, head);
    if (step === "threw") {
      return "threw";
    }
    if (step === "refused") {
      break;
    }
    hasWritten = true;
    if (step === "partial") {
      break;
    }
    [head] = ctx.outbound;
  }
  if (hasWritten) {
    return "wrote";
  }
  return "idle";
}

/** A write that throws means the socket is gone: end it and release like a close. */
function destroyAfterWriteThrow(ctx: ConnectionContext): void {
  if (!ctx.isDestroyed) {
    ctx.isDestroyed = true;
    try {
      ctx.transport.destroy();
    } catch (error) {
      // Already gone; the release below is what matters.
      ctx.logger.warn("connection transport destroy threw after write failure", { error });
    }
  }
  ctx.steer.feed({ kind: "socketClosed" });
}

/** A payload bound for one stream's share of the queue. */
export interface StreamFrame {
  readonly stream: ActiveStream;
  readonly payload: JsonValue;
}

/** Encoded bytes bound for one stream's share of the queue. */
export interface StreamBytes {
  readonly stream: ActiveStream;
  readonly bytes: Uint8Array;
}

/** Writes what the transport takes, then reports the write to the machine and runs the drain edges. */
export function flush(ctx: ConnectionContext): void {
  if (ctx.isFlushing || ctx.hasReleased || ctx.outboundBatchDepth > 0) {
    return;
  }
  ctx.isFlushing = true;
  const result = writeQueued(ctx);
  ctx.isFlushing = false;
  if (result === "threw") {
    destroyAfterWriteThrow(ctx);
    return;
  }
  if (result === "wrote") {
    ctx.steer.feed({ kind: "outboundActivity", isAccepted: true });
  }
  ctx.steer.drainEdges();
}

/** Commits synchronous viewer state and its ordered frames before transport/drain callbacks can reenter. */
export function batchOutbound(ctx: ConnectionContext, commit: () => void): void {
  ctx.outboundBatchDepth += 1;
  try {
    commit();
  } finally {
    ctx.outboundBatchDepth -= 1;
    flush(ctx);
  }
}

/**
 * Queues a reply, or the hello or refusal that answers in a reply's place. A reply too large for
 * one frame never costs the connection: it is logged and answered in its place with the code the
 * wire gives an internal failure, so the request still gets exactly one answer, in order.
 */
export function enqueueFrame(ctx: ConnectionContext, payload: JsonValue): void {
  const encoded = encodeFrame(payload);
  if (encoded.ok) {
    enqueueBytes(ctx, encoded.value, { owner: undefined });
    return;
  }
  ctx.logger.error("reply too large for one frame; answered in its place", {
    verb: ctx.activeEntry?.verb ?? "none",
    byteLength: encoded.error.byteLength,
  });
  const refusal = encodeFrame(buildErrorFrame(replyTooLargeFailure()));
  if (!refusal.ok) {
    destroyForLimit(ctx);
    return;
  }
  enqueueBytes(ctx, refusal.value, { owner: undefined });
}

/**
 * Queues a reply that carries a handover. The handover goes with the frame into the queue, so it is settled by how
 * the frame's write ends; a reply that cannot be framed returns it and is answered in its place as any reply is.
 */
export function enqueueHandedReply(ctx: ConnectionContext, reply: HandedReply<JsonObject>): void {
  const handover = reply.handover.claim();
  const encoded = encodeFrame(buildOkFrame(reply.result));
  if (!encoded.ok) {
    handover?.returned();
    enqueueFrame(ctx, buildOkFrame(reply.result));
    return;
  }
  enqueueBytes(ctx, encoded.value, { owner: undefined, handover });
}

/** What `frames` take on the wire together. */
export function totalBytes(frames: readonly Uint8Array[]): number {
  return frames.reduce((total, frame) => total + frame.byteLength, 0);
}

/** Queues a whole paint without flushing; its caller commits viewer state before the drain can reenter. */
export function enqueueStreamFrames(
  ctx: ConnectionContext,
  batch: { readonly stream: ActiveStream; readonly frames: readonly Uint8Array[] },
): boolean {
  const { stream, frames } = batch;
  if (ctx.isEnded || ctx.hasReleased || stream.isGone) {
    return false;
  }
  const byteLength = totalBytes(frames);
  if (ctx.outboundBytes + byteLength > MAX_OUTBOUND_BUFFER_BYTES) {
    destroyForLimit(ctx);
    return false;
  }
  for (const bytes of frames) {
    ctx.outbound.push({ bytes, offset: 0, owner: stream });
  }
  ctx.outboundBytes += byteLength;
  stream.queuedBytes += byteLength;
  stream.queuedFrames += frames.length;
  return true;
}

/**
 * The exit and diverged notices bypass the observer caps, so a stream that is behind still hears
 * that it ended or lost output, and they still count toward the connection's outbound total.
 */
export function enqueueUncounted(ctx: ConnectionContext, frame: StreamFrame): void {
  const encoded = encodeFrame(frame.payload);
  if (!encoded.ok) {
    destroyForLimit(ctx);
    return;
  }
  enqueueBytes(ctx, encoded.value, { owner: frame.stream, uncounted: true });
}

/**
 * Enqueues a stream's frame behind the observer caps. Past either cap the observer drops its own
 * wholly unsent frames at that moment and takes no output until its queue drains, so what
 * follows the diverged notice is fresh.
 */
export function enqueueCounted(ctx: ConnectionContext, frame: StreamFrame): DeliveryOutcome {
  const encoded = encodeFrame(frame.payload);
  if (!encoded.ok) {
    destroyForLimit(ctx);
    return "queued";
  }
  return enqueueCountedBytes(ctx, { stream: frame.stream, bytes: encoded.value });
}

export function enqueueCountedBytes(ctx: ConnectionContext, chunk: StreamBytes): DeliveryOutcome {
  const { stream, bytes } = chunk;
  if (
    stream.queuedBytes + bytes.byteLength > MAX_OBSERVER_QUEUE_BYTES ||
    stream.queuedFrames + 1 > MAX_OBSERVER_QUEUE_FRAMES
  ) {
    dropOwnQueued(ctx, stream);
    stream.shouldReportDrain = true;
    stream.isDroppingOutput = true;
    return "overflow";
  }
  enqueueBytes(ctx, bytes, { owner: stream });
  return "queued";
}
