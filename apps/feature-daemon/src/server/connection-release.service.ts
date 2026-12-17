import type { Principal } from "#kernel/principal.ts";
import type { ConnectionContext } from "./connection-context.types.ts";
import { clearTimerNamed } from "./connection-timers.service.ts";

function releaseStreams(ctx: ConnectionContext): void {
  for (const stream of [...ctx.streams]) {
    try {
      stream.subscription?.unsubscribe();
    } catch (error) {
      ctx.logger.warn("unsubscribing stream during release threw", { error });
    }
    try {
      stream.disposeObserver?.();
    } catch (error) {
      ctx.logger.warn("disposing stream observer during release threw", { error });
    }
    stream.disposeObserver = undefined;
  }
  ctx.streams.length = 0;
  ctx.pendingStream = undefined;
}

/** Releases the session, the token binding, the unauthenticated slot and the inbound budget the connection held. */
function releaseHeldResources(ctx: ConnectionContext, hasUnauthenticatedSlot: boolean): void {
  const { principal, boundToken } = ctx;
  if (principal !== undefined) {
    try {
      releaseAttribution(ctx, principal);
    } catch (error) {
      ctx.logger.warn("releasing attach attribution threw", { error });
    }
    try {
      ctx.features.access.releaseSession(principal);
    } catch (error) {
      ctx.logger.warn("releasing access session threw", { error });
    }
    ctx.principal = undefined;
  }
  if (boundToken !== undefined) {
    try {
      ctx.host.unbindSession(boundToken, ctx.control);
    } catch (error) {
      ctx.logger.warn("unbinding session token threw", { error });
    }
    ctx.boundToken = undefined;
  }
  if (hasUnauthenticatedSlot) {
    ctx.host.releaseUnauthenticatedSlot();
  }
  ctx.host.releaseInbound(ctx.chargedBytes);
  ctx.chargedBytes = 0;
}

/**
 * Returns the handover of every reply still queued, a frame begun but not finished included: none of them will
 * reach the peer now, so what each carries goes back where it came from.
 */
function returnUnwrittenReplies(ctx: ConnectionContext): void {
  for (const entry of ctx.outbound) {
    const { handover } = entry;
    entry.handover = undefined;
    handover?.returned();
  }
}

/**
 * Stamps every recorded generation `faultTruncated` for losing this connection and forgets
 * them, so the release stamps what it knows and a spawn completing after the release stamps
 * its own the same way. Each stamp is contained: one failure breaks nothing else.
 */
export function stampOwnedEpisodes(ctx: ConnectionContext): void {
  const owned = ctx.ownedEpisodes.splice(0);
  for (const episode of owned) {
    try {
      ctx.features.seats.stampOwnershipLost(episode);
    } catch (error) {
      ctx.logger.warn("ownership stamp failed", { episode, error });
    }
  }
}

/** An attach principal's connection is its only one, so the writer forgets its markers with it. */
export function releaseAttribution(ctx: ConnectionContext, released: Principal): void {
  if (released.kind === "attach") {
    ctx.features.attribution.releaseAttachPrincipal(released);
  }
}

/**
 * Releases everything the connection holds, once: the timers, the streams, the generations it spawned,
 * the rest, the waiting call it runs, and last the replies it never wrote.
 */
export function releaseEverything(ctx: ConnectionContext, hasUnauthenticatedSlot: boolean): void {
  if (ctx.hasReleased) {
    return;
  }
  ctx.hasReleased = true;
  clearTimerNamed(ctx, "auth");
  clearTimerNamed(ctx, "idle");
  clearTimerNamed(ctx, "incomplete");
  releaseStreams(ctx);
  // The connection is gone, so every generation it spawned ends `faultTruncated` here, keyed by
  // episode identity, ahead of the session, slot and inbound release below.
  stampOwnedEpisodes(ctx);
  releaseHeldResources(ctx, hasUnauthenticatedSlot);
  // A waiting call it runs stops waiting: no reply can reach the peer, and none holds the drain.
  ctx.lifetime.abort();
  // Then the replies it never wrote give back what they carry, once its own waits are gone, so none of them is
  // handed what this connection just gave back.
  returnUnwrittenReplies(ctx);
}
