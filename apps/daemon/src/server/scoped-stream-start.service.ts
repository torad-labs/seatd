import { buildErrorFrame, buildOkFrame } from "@seatd/protocol/frame-builders";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { writeSubscribeEventsFilter } from "@seatd/protocol/subscribe-events-filter";
import type { DeliveryOutcome, ScopedSeatEvent, ScopedWantedKind } from "#features/events/event.types.ts";
import type { ConnectionContext, ScopedStream, ScopedStreamFlavor } from "./connection-context.types.ts";
import type { DispatchOutcome } from "./dispatch-outcome.types.ts";
import { enqueueFrame } from "./outbound-queue.service.ts";
import { deliverScopedToStream } from "./scoped-delivery.service.ts";
import { removeStream } from "./stream-registry.service.ts";
import { observerCapFailure } from "./wire-errors.policy.ts";

type ScopedStreamOutcome = Extract<DispatchOutcome, { readonly kind: "subscribeEventsStream" }>;

/** The kinds the subscriber asked for, as a set the events service checks before it builds anything for it. */
function kindsOf(flavor: ScopedStreamFlavor): ReadonlySet<ScopedWantedKind> | undefined {
  const kinds = flavor.filter?.kinds;
  if (kinds === undefined) {
    return undefined;
  }
  return new Set(kinds);
}

function newScopedStream(ctx: ConnectionContext, flavor: ScopedStreamFlavor): ScopedStream {
  const stream: ScopedStream = {
    streamKind: "scoped",
    kinds: kindsOf(flavor),
    takesAssessed: flavor.filter?.assessed === true,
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

/** The acknowledgement names the filter it applies, so a client can tell it from a daemon that ignored one. */
function scopedAck(outcome: ScopedStreamOutcome): JsonObject {
  const filter = writeSubscribeEventsFilter(outcome.filter);
  if (outcome.scope === "group" && outcome.group !== undefined) {
    return { subscribed: true, scope: "group", group: outcome.group, ...filter };
  }
  return { subscribed: true, scope: "all", ...filter };
}

export function startScopedStreamFlow(ctx: ConnectionContext, outcome: ScopedStreamOutcome): void {
  const flavor: ScopedStreamFlavor = {
    kind: "scopedSubscriber",
    scope: outcome.scope,
    group: outcome.group,
    filter: outcome.filter,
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
          requester: event.requester,
          pid: event.pid,
          isPipe: event.isPipe,
        },
      });
    }
  }
}
