import type { DecodedFrame } from "@seatd/protocol/frame-codec";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import {
  INCOMPLETE_FRAME_DEADLINE_MS,
  MAX_FRAMES_PER_CHUNK,
  MAX_QUEUED_VERB_FRAMES,
} from "@seatd/protocol/limits";
import type { AuthenticationFailure } from "#features/access/access.service.ts";
import type { Principal } from "#kernel/principal.ts";
import { ROOT_REALM } from "#kernel/realm.types.ts";
import { parseSeatName } from "#kernel/seat-name.ts";
import type { TokenRefusal } from "./connection.types.ts";
import type { ConnectionContext } from "./connection-context.types.ts";
import { destroyForLimit } from "./connection-limit.service.ts";
import { clearTimerNamed } from "./connection-timers.service.ts";
import { textFieldOf } from "./frame-fields.policy.ts";
import { effectiveRealmOf } from "./launch-realm.service.ts";
import { pump, queueVerbFrame } from "./verb-pump.service.ts";

/**
 * The shared budget bounds buffered input, not lifetime traffic (docs/agent-integration.md:161,
 * SocketServer.kt:1578-1583): after every decode the connection holds only the decoder's
 * retained tail, and only that remainder is released on close. Malformed frames and the
 * frame-cap drop land here too, since the reconcile runs on every push.
 */
function refundConsumedInbound(ctx: ConnectionContext): void {
  const retained = ctx.decoder.bufferedByteLength;
  const refund = ctx.chargedBytes - retained;
  if (refund > 0) {
    ctx.chargedBytes = retained;
    ctx.host.releaseInbound(refund);
  }
}

/** Each unfinished frame has its own deadline: a frame that finished ends its own, and what follows it starts anew. */
function noteBuffered(ctx: ConnectionContext, finished: readonly DecodedFrame[]): void {
  const isHoldingPart = ctx.decoder.bufferedByteLength > 0;
  if (finished.length > 0 || !isHoldingPart) {
    clearTimerNamed(ctx, "incomplete");
  }
  if (isHoldingPart && ctx.timers.incomplete === undefined && !ctx.isEnded) {
    ctx.timers.incomplete = ctx.clock.setTimer(INCOMPLETE_FRAME_DEADLINE_MS, (): void => {
      ctx.timers.incomplete = undefined;
      destroyForLimit(ctx, "incompleteFrame");
    });
  }
}

/**
 * The peer hears the legacy's one text for every bad token (`server/SocketServer.kt:1516-1521`).
 * The log keeps why, so an operator can tell an expired attach token from an unknown or empty one.
 * The token itself is never logged.
 */
function refuseToken(
  ctx: ConnectionContext,
  refusal: TokenRefusal,
  cause: AuthenticationFailure["kind"] | "malformedFrame" | "noToken" | "alreadyConnected" | "scopedEndpoint",
): void {
  ctx.logger.warn("token refused", { cause });
  ctx.steer.feed({ kind: "tokenFrame", outcome: { kind: "refused", refusal } });
}

function attenuatePrincipal(principal: Principal, realmSeat: string): Principal | undefined {
  if (principal.kind === "attach") {
    return principal;
  }
  const parsed = parseSeatName(realmSeat);
  if (parsed.ok) {
    return { kind: "seat", seat: parsed.value };
  }
  return undefined;
}

const LAUNCH_KEY = /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/u;
function handleTokenFrame(ctx: ConnectionContext, payload: JsonValue): void {
  const token = textFieldOf(payload, "token");
  if (token === undefined) {
    refuseToken(ctx, "invalidToken", "noToken");
    return;
  }
  const { launchControl } = ctx.features;
  let realm = ROOT_REALM;
  if (launchControl !== undefined) {
    const resolved = effectiveRealmOf(launchControl, ctx.transport, token);
    if (resolved === undefined) {
      refuseToken(ctx, "invalidToken", "scopedEndpoint");
      return;
    }
    realm = resolved;
  }
  const authenticated = ctx.features.access.authenticate(token);
  if (!authenticated.ok) {
    refuseToken(ctx, "invalidToken", authenticated.error.kind);
    return;
  }
  let principal: Principal | undefined = authenticated.value;
  if (realm.kind === "scoped") {
    principal = attenuatePrincipal(authenticated.value, realm.seat);
  }
  if (principal === undefined) {
    refuseToken(ctx, "invalidToken", "scopedEndpoint");
    return;
  }
  if (!ctx.host.bindSession({ token, principal, control: ctx.control })) {
    refuseToken(ctx, "alreadyConnected", "alreadyConnected");
    return;
  }
  const launcherKey = textFieldOf(payload, "launcherKey");
  if (launcherKey !== undefined && LAUNCH_KEY.test(launcherKey)) {
    ctx.launcherKey = launcherKey;
    ctx.launcherChallenge = ctx.transport.challenge;
  }
  ctx.principal = principal;
  ctx.realm = realm;
  ctx.boundToken = token;
  ctx.steer.feed({ kind: "tokenFrame", outcome: { kind: "resolved", principal, token } });
}

function handleMalformedFrame(ctx: ConnectionContext): void {
  if (ctx.state.kind === "preAuth") {
    refuseToken(ctx, "invalidToken", "malformedFrame");
    return;
  }
  ctx.pending.push({ kind: "malformed", reason: "malformed frame" });
  pump(ctx);
}

function handlePayload(ctx: ConnectionContext, payload: JsonValue): void {
  if (ctx.state.kind === "preAuth") {
    handleTokenFrame(ctx, payload);
    return;
  }
  queueVerbFrame(ctx, payload);
}

function handleFrames(ctx: ConnectionContext, frames: readonly DecodedFrame[]): void {
  for (const frame of frames) {
    if (ctx.isEnded || ctx.hasReleased) {
      return;
    }
    if (ctx.refusedForBacklog > 0 || ctx.pending.length >= MAX_QUEUED_VERB_FRAMES) {
      // Preserve reply order without retaining overflow payloads or admitting more verbs.
      if (ctx.refusedForBacklog >= MAX_FRAMES_PER_CHUNK) {
        destroyForLimit(ctx, "pendingFrames");
        return;
      }
      ctx.refusedForBacklog += 1;
    } else if (frame.kind === "malformed") {
      handleMalformedFrame(ctx);
    } else {
      handlePayload(ctx, frame.payload);
    }
  }
}

/**
 * A chunk of bytes arrived: charged to the shared inbound budget, decoded, the consumed part
 * refunded, and every whole frame handled in order. A frame that is no token before
 * authentication, and a verb before the token, never reach the pump.
 */
export function receiveChunk(ctx: ConnectionContext, chunk: Uint8Array): void {
  if (ctx.isEnded || ctx.hasReleased) {
    return;
  }
  const isAuthenticated = ctx.state.kind === "authenticated" || ctx.state.kind === "streaming";
  if (!ctx.host.chargeInbound(chunk.byteLength, isAuthenticated)) {
    destroyForLimit(ctx, "inboundBudget");
    return;
  }
  ctx.chargedBytes += chunk.byteLength;
  const outcome = ctx.decoder.push(chunk);
  refundConsumedInbound(ctx);
  if (outcome.hasHitFrameCap) {
    destroyForLimit(ctx, "framesPerChunk");
    return;
  }
  noteBuffered(ctx, outcome.frames);
  handleFrames(ctx, outcome.frames);
}
