import { buildErrorFrame, buildHelloFrame } from "@seatd/protocol/frame-builders";
import { CLOSED_AS_IDLE } from "#kernel/verb-handler.ts";
import type { ConnectionEffect } from "./connection.types.ts";
import type { ConnectionContext } from "./connection-context.types.ts";
import { releaseEverything } from "./connection-release.service.ts";
import { armAuthDeadline, armIdleLease, clearTimerNamed } from "./connection-timers.service.ts";
import { enqueueFrame } from "./outbound-queue.service.ts";
import { removeStream } from "./stream-registry.service.ts";
import { helloCapabilitiesOf } from "./verb-extensions.policy.ts";
import { runActiveVerb } from "./verb-pump.service.ts";
import { idleTimeoutFailure, tokenRefusalFailure } from "./wire-errors.policy.ts";

type LeaseEffect = Extract<
  ConnectionEffect,
  {
    readonly kind:
      | "holdUnauthenticatedSlot"
      | "releaseUnauthenticatedSlot"
      | "armAuthDeadline"
      | "cancelAuthDeadline"
      | "armIdleLease"
      | "suspendIdleLease";
  }
>;

type ReplyEffect = Extract<
  ConnectionEffect,
  { readonly kind: "sendHello" | "refuseToken" | "sendIdleTimeout" | "refuseVerb" }
>;

type VerbEffect = Extract<
  ConnectionEffect,
  { readonly kind: "dispatch" | "startStream" | "releaseLateObserver" }
>;

type SocketEffect = Extract<
  ConnectionEffect,
  { readonly kind: "endSocket" | "destroy" | "releaseConnection" | "bindSession" | "rejected" }
>;

function runLeaseEffect(ctx: ConnectionContext, effect: LeaseEffect): void {
  switch (effect.kind) {
    case "holdUnauthenticatedSlot":
      ctx.host.acquireUnauthenticatedSlot();
      return;
    case "releaseUnauthenticatedSlot":
      ctx.host.releaseUnauthenticatedSlot();
      return;
    case "armAuthDeadline":
      armAuthDeadline(ctx, effect.ms);
      return;
    case "cancelAuthDeadline":
      clearTimerNamed(ctx, "auth");
      return;
    case "armIdleLease":
      armIdleLease(ctx, effect.ms);
      return;
    case "suspendIdleLease":
      clearTimerNamed(ctx, "idle");
      return;
    default: {
      const unreachable: never = effect;
      throw new Error(`unreachable lease effect ${JSON.stringify(unreachable)}`);
    }
  }
}

function runReplyEffect(ctx: ConnectionContext, effect: ReplyEffect): void {
  switch (effect.kind) {
    case "sendHello":
      enqueueFrame(ctx, buildHelloFrame(helloCapabilitiesOf(ctx.features.extensions), ctx.launcherChallenge));
      return;
    case "refuseToken":
      enqueueFrame(ctx, buildErrorFrame(tokenRefusalFailure(effect.refusal)));
      return;
    case "sendIdleTimeout":
      enqueueFrame(ctx, buildErrorFrame(idleTimeoutFailure()));
      // The release that follows hears only that the socket closed, so why it did is said here.
      ctx.lifetime.abort(CLOSED_AS_IDLE);
      return;
    case "refuseVerb": {
      const refusal = ctx.activeEntry?.failure;
      ctx.activeEntry = undefined;
      if (refusal !== undefined) {
        enqueueFrame(ctx, buildErrorFrame(refusal));
      }
      return;
    }
    default: {
      const unreachable: never = effect;
      throw new Error(`unreachable reply effect ${JSON.stringify(unreachable)}`);
    }
  }
}

function launchActiveVerb(ctx: ConnectionContext, isStreamVerb: boolean): void {
  void runActiveVerb(ctx, isStreamVerb).catch((error: unknown) => {
    const verb = ctx.activeEntry?.verb ?? "unknown";
    ctx.logger.error("active verb execution failed unexpectedly", { verb, isStreamVerb, error });
    ctx.activeEntry = undefined;
    ctx.isPumping = false;
    try {
      ctx.control.destroy();
    } catch (destroyError) {
      ctx.logger.error("destroying connection after verb failure threw", { verb, error: destroyError });
    }
  });
}

function runVerbEffect(ctx: ConnectionContext, effect: VerbEffect): void {
  switch (effect.kind) {
    case "dispatch":
      launchActiveVerb(ctx, false);
      return;
    case "startStream":
      launchActiveVerb(ctx, true);
      return;
    case "releaseLateObserver": {
      const late = ctx.pendingStream;
      ctx.pendingStream = undefined;
      if (late !== undefined) {
        try {
          late.subscription?.unsubscribe();
        } catch (error) {
          ctx.logger.warn("unsubscribing late observer threw", { error });
        }
        try {
          removeStream(ctx, late);
        } catch (error) {
          ctx.logger.warn("removing late stream threw", { error });
        }
      }
      return;
    }
    default: {
      const unreachable: never = effect;
      throw new Error(`unreachable verb effect ${JSON.stringify(unreachable)}`);
    }
  }
}

function runSocketEffect(ctx: ConnectionContext, effect: SocketEffect): void {
  switch (effect.kind) {
    case "endSocket":
      try {
        ctx.transport.end();
      } catch (error) {
        ctx.logger.warn("ending connection socket threw", { error });
      }
      return;
    case "destroy":
      clearTimerNamed(ctx, "auth");
      clearTimerNamed(ctx, "idle");
      clearTimerNamed(ctx, "incomplete");
      if (!ctx.isDestroyed) {
        ctx.isDestroyed = true;
        try {
          ctx.transport.destroy();
        } catch (error) {
          ctx.logger.warn("destroying connection socket threw", { error });
        }
      }
      return;
    case "releaseConnection":
      try {
        releaseEverything(ctx, effect.hasUnauthenticatedSlot);
      } catch (error) {
        ctx.logger.error("releasing connection resources threw", { error });
      }
      return;
    case "bindSession":
    case "rejected":
      return;
    default: {
      const unreachable: never = effect;
      throw new Error(`unreachable socket effect ${JSON.stringify(unreachable)}`);
    }
  }
}

function runEffect(ctx: ConnectionContext, effect: ConnectionEffect): void {
  switch (effect.kind) {
    case "holdUnauthenticatedSlot":
    case "releaseUnauthenticatedSlot":
    case "armAuthDeadline":
    case "cancelAuthDeadline":
    case "armIdleLease":
    case "suspendIdleLease":
      runLeaseEffect(ctx, effect);
      return;
    case "sendHello":
    case "refuseToken":
    case "sendIdleTimeout":
    case "refuseVerb":
      runReplyEffect(ctx, effect);
      return;
    case "dispatch":
    case "startStream":
    case "releaseLateObserver":
      runVerbEffect(ctx, effect);
      return;
    case "endSocket":
    case "destroy":
    case "releaseConnection":
    case "bindSession":
    case "rejected":
      runSocketEffect(ctx, effect);
      return;
    default: {
      const unreachable: never = effect;
      throw new Error(`unreachable connection effect ${JSON.stringify(unreachable)}`);
    }
  }
}

/** Runs the effects a transition asked for, in the order it listed them. */
export function runEffects(ctx: ConnectionContext, effects: readonly ConnectionEffect[]): void {
  for (const effect of effects) {
    runEffect(ctx, effect);
  }
}
