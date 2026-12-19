import { buildErrorFrame, buildOkFrame } from "@seatd/protocol/frame-builders";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { DeliveryOutcome, ScopedSeatEvent } from "#features/events/event.types.ts";
import type { ConnectionContext, ScopedStream, ScopedStreamFlavor } from "./connection-context.types.ts";
import type { DispatchOutcome } from "./dispatch-outcome.types.ts";
import { enqueueFrame } from "./outbound-queue.service.ts";
import { deliverScopedToStream } from "./stream-delivery.service.ts";
import { removeStream } from "./stream-registry.service.ts";
import { observerCapFailure } from "./wire-errors.policy.ts";

type ScopedStreamOutcome = Extract<DispatchOutcome, { readonly kind: "subscribeEventsStream" }>;

function newScopedStream(ctx: ConnectionContext, flavor: ScopedStreamFlavor): ScopedStream {
  const stream: ScopedStream = {
    streamKind: "scoped",
    deliver(event: ScopedSeatEvent): DeliveryOutcome {
      if (stream.isHolding) {
        stream.held.push(event);
        return "queued";
      }
      return deliverScopedToStream(ctx, { stream, event });
    },
    flavor,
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

function scopedAck(outcome: ScopedStreamOutcome): JsonObject {
  if (outcome.scope === "group" && outcome.group !== undefined) {
    return { subscribed: true, scope: "group", group: outcome.group };
  }
  return { subscribed: true, scope: "all" };
}

export function startScopedStreamFlow(ctx: ConnectionContext, outcome: ScopedStreamOutcome): void {
  const flavor: ScopedStreamFlavor = {
    kind: "scopedSubscriber",
    scope: outcome.scope,
    group: outcome.group,
  };
  const stream = newScopedStream(ctx, flavor);
  ctx.streams.push(stream);
  const subscribed = ctx.features.events.subscribeScoped(stream);
  if (!subscribed.ok) {
    removeStream(ctx, stream);
    let label = "all";
    if (outcome.scope === "group" && outcome.group !== undefined) {
      label = `group:${outcome.group}`;
    }
    enqueueFrame(ctx, buildErrorFrame(observerCapFailure(label, false)));
    ctx.steer.feed({ kind: "observerRegistrationFailed" });
    return;
  }
  if (ctx.isEnded || ctx.hasReleased || stream.isGone) {
    subscribed.value.unsubscribe();
    removeStream(ctx, stream);
    ctx.steer.feed({ kind: "observerRegistrationFailed" });
    return;
  }
  stream.subscription = subscribed.value;
  ctx.pendingStream = stream;
  enqueueFrame(ctx, buildOkFrame(scopedAck(outcome)));
  ctx.steer.feed({ kind: "observerRegistered" });
  ctx.pendingStream = undefined;
  stream.isHolding = false;
  for (const event of stream.held) {
    if (ctx.isEnded || ctx.hasReleased || stream.isGone) {
      break;
    }
    if (deliverScopedToStream(ctx, { stream, event }) === "overflow") {
      deliverScopedToStream(ctx, {
        stream,
        event: {
          kind: "diverged",
          seat: event.seat,
          seq: event.seq,
          activity: event.activity,
          group: event.group,
          pid: event.pid,
          isPipe: event.isPipe,
        },
      });
    }
  }
}
