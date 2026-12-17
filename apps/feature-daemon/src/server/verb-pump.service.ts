import { buildErrorFrame, buildOkFrame } from "@seatd/protocol/frame-builders";
import { guardFrame } from "@seatd/protocol/frame-guard";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { ConnectionContext, PendingEntry } from "./connection-context.types.ts";
import { releaseAttribution, stampOwnedEpisodes } from "./connection-release.service.ts";
import { precheckVerb } from "./dispatch.service.ts";
import type { DispatchOutcome } from "./dispatch-outcome.types.ts";
import { textFieldOf } from "./frame-fields.policy.ts";
import { batchOutbound, enqueueFrame, enqueueHandedReply } from "./outbound-queue.service.ts";
import { dropStreamsPast } from "./stream-registry.service.ts";
import { type StreamOutcome, startStreamFlow } from "./stream-start.service.ts";
import { isRegisteredVerb } from "./verb-extensions.policy.ts";
import {
  applyViewportRetarget,
  type PreparedRetarget,
  prepareViewportRetarget,
} from "./viewport-retarget.service.ts";
import { guardFailure, infrastructureFailure, tokenRefusalFailure } from "./wire-errors.policy.ts";

/**
 * The active verb is answered, or its connection ended under it: the pump frees, the machine
 * learns the verb settled, which re-arms the idle lease it held, and the next queued frame runs.
 */
function settleActiveVerb(ctx: ConnectionContext): void {
  ctx.activeEntry = undefined;
  ctx.isPumping = false;
  ctx.steer.feed({ kind: "verbSettled" });
  pump(ctx);
}

/**
 * A feature threw past dispatch or inside stream setup
 * (`03-layers-and-boundaries.md`, `server/Dispatch.kt:293`): log the cause with the verb, answer
 * the ordered `SPAWN_FAILED` the request was owed, and settle the machine the way a refused
 * stream would so the pump continues. The connection survives; only the caps path destroys it.
 */
function failActiveVerb(ctx: ConnectionContext, error: unknown, isStreamVerb: boolean): void {
  const verb = ctx.activeEntry?.verb ?? "unknown";
  ctx.logger.error("verb infrastructure failure", { verb, error });
  if (!(ctx.isEnded || ctx.hasReleased)) {
    enqueueFrame(ctx, buildErrorFrame(infrastructureFailure()));
    if (isStreamVerb) {
      ctx.steer.feed({ kind: "observerRegistrationFailed" });
    }
  }
  settleActiveVerb(ctx);
}

function answerRefusal(
  ctx: ConnectionContext,
  outcome: Extract<DispatchOutcome, { readonly kind: "refused" }>,
  isStreamVerb: boolean,
): void {
  enqueueFrame(ctx, buildErrorFrame(outcome.failure));
  if (isStreamVerb) {
    ctx.steer.feed({ kind: "observerRegistrationFailed" });
  }
  settleActiveVerb(ctx);
}

/**
 * The ack echoes the requested grid, then this connection's seat-matching viewport streams
 * retarget and repaint behind it, so the ack still precedes the output
 * (`SocketServer.kt:1160-1217`). The repaints are computed before the ack is queued, so a
 * paint failure answers this resize rather than trailing its reply; nothing has retargeted
 * yet at that point. The ack, all crop state and repaint admission commit before any flush:
 * an armed drain resync behind the ack must already use the accepted geometry, even when
 * a full observer queue defers its repaint. A seat this connection holds no viewport for is "not mine": the grow
 * already ran inside dispatch, and nothing retargets.
 */
function answerResize(
  ctx: ConnectionContext,
  outcome: Extract<DispatchOutcome, { readonly kind: "viewportResize" }>,
): void {
  let retarget: PreparedRetarget;
  try {
    retarget = prepareViewportRetarget(ctx, { seat: outcome.seat, viewport: outcome.viewport });
  } catch (error) {
    failActiveVerb(ctx, error, false);
    return;
  }
  batchOutbound(ctx, (): void => {
    enqueueFrame(
      ctx,
      buildOkFrame({ viewport: true, cols: outcome.viewport.cols, rows: outcome.viewport.rows }),
    );
    applyViewportRetarget(ctx, { prepared: retarget, viewport: outcome.viewport });
  });
  settleActiveVerb(ctx);
}

function openStream(ctx: ConnectionContext, outcome: StreamOutcome): void {
  const streamMark = ctx.streams.length;
  try {
    startStreamFlow(ctx, outcome);
  } catch (error) {
    // The setup pushed its stream before subscribing, so anything it added past the mark is a
    // half-registered ghost: drop its subscription and forget it before answering.
    dropStreamsPast(ctx, streamMark);
    failActiveVerb(ctx, error, true);
    return;
  }
  settleActiveVerb(ctx);
}

function answerOutcome(ctx: ConnectionContext, outcome: DispatchOutcome, isStreamVerb: boolean): void {
  switch (outcome.kind) {
    case "reply":
    case "spawned":
      enqueueFrame(ctx, buildOkFrame(outcome.result));
      settleActiveVerb(ctx);
      return;
    case "handedReply":
      enqueueHandedReply(ctx, outcome);
      settleActiveVerb(ctx);
      return;
    case "refused":
      answerRefusal(ctx, outcome, isStreamVerb);
      return;
    case "viewportResize":
      answerResize(ctx, outcome);
      return;
    case "attachStream":
    case "subscribeStream":
      openStream(ctx, outcome);
      return;
    default: {
      const unreachable: never = outcome;
      throw new Error(`unreachable dispatch outcome ${JSON.stringify(unreachable)}`);
    }
  }
}

/**
 * An outcome whose connection ended before it could be answered gives back what it holds: a handed reply's handover
 * goes back where it came from, since its frame will never be written. Every other outcome holds nothing.
 */
function returnUnanswered(outcome: DispatchOutcome): void {
  switch (outcome.kind) {
    case "handedReply":
      outcome.handover.returned();
      return;
    case "reply":
    case "refused":
    case "spawned":
    case "viewportResize":
    case "attachStream":
    case "subscribeStream":
      return;
    default: {
      const unreachable: never = outcome;
      throw new Error(`unreachable dispatch outcome ${JSON.stringify(unreachable)}`);
    }
  }
}

function verbTextOf(payload: JsonValue): string {
  return textFieldOf(payload, "verb") ?? "";
}

function buildPending(ctx: ConnectionContext, payload: JsonValue): PendingEntry {
  const guarded = guardFrame(payload, (candidate: string): boolean =>
    isRegisteredVerb(ctx.features.extensions, candidate),
  );
  if (!guarded.ok) {
    return {
      kind: "verb",
      verb: verbTextOf(payload),
      verbName: undefined,
      args: undefined,
      failure: guardFailure(guarded.error, verbTextOf(payload)),
    };
  }
  if (guarded.value.kind === "response") {
    return { kind: "malformed", reason: "unexpected response frame" };
  }
  const { verb, args } = guarded.value;
  const self = ctx.principal;
  if (self === undefined) {
    return { kind: "verb", verb, verbName: verb, args, failure: tokenRefusalFailure("invalidToken") };
  }
  return {
    kind: "verb",
    verb,
    verbName: verb,
    args,
    failure: precheckVerb({ features: ctx.features, principal: self, verb, args }),
  };
}

function stepPump(ctx: ConnectionContext): void {
  const next = ctx.pending.shift();
  if (next === undefined) {
    if (ctx.refusedForBacklog === 0) {
      return;
    }
    batchOutbound(ctx, () => {
      while (ctx.refusedForBacklog > 0 && !ctx.isEnded && !ctx.hasReleased) {
        ctx.refusedForBacklog -= 1;
        enqueueFrame(
          ctx,
          buildErrorFrame({
            code: "SPAWN_FAILED",
            reason: "verb queue full; retry after outstanding replies",
          }),
        );
      }
    });
    return;
  }
  if (next.kind === "malformed") {
    enqueueFrame(ctx, buildErrorFrame({ code: "MALFORMED", reason: next.reason }));
    pump(ctx);
    return;
  }
  if (next.failure !== undefined || next.verbName === undefined) {
    ctx.activeEntry = next;
    ctx.steer.feed({ kind: "verbFrame", verb: next.verb, isAuthorized: false });
    ctx.activeEntry = undefined;
    pump(ctx);
    return;
  }
  ctx.activeEntry = next;
  ctx.isPumping = true;
  ctx.steer.feed({ kind: "verbFrame", verb: next.verb, isAuthorized: true });
}

/** Takes one received payload into the queue of verbs: guarded and prechecked now, run in its turn. */
export function queueVerbFrame(ctx: ConnectionContext, payload: JsonValue): void {
  let entry: PendingEntry;
  try {
    entry = buildPending(ctx, payload);
  } catch (error) {
    ctx.logger.error("prechecking a verb frame threw unexpectedly", { error });
    // Replies carry no request id: the failure waits its turn behind any verb still running, as a refusal does.
    entry = {
      kind: "verb",
      verb: verbTextOf(payload),
      verbName: undefined,
      args: undefined,
      failure: infrastructureFailure(),
    };
  }
  ctx.pending.push(entry);
  pump(ctx);
}

/**
 * Runs the next queued frame when no verb is running. A malformed frame and a client reply answer
 * `MALFORMED` in their turn, a refused verb is answered through the machine, and an authorized
 * verb holds the pump until it settles.
 */
export function pump(ctx: ConnectionContext): void {
  if (ctx.isPumping || ctx.hasReleased || ctx.isEnded) {
    return;
  }
  try {
    stepPump(ctx);
  } catch (error) {
    ctx.logger.error("verb pump failed unexpectedly; closing connection", { error });
    ctx.activeEntry = undefined;
    ctx.isPumping = false;
    try {
      ctx.control.destroy();
    } catch (destroyError) {
      ctx.logger.error("destroying connection after pump failure threw", { error: destroyError });
    }
  }
}

/** Runs the authorized verb the machine asked for, and answers it in order. */
export async function runActiveVerb(ctx: ConnectionContext, isStreamVerb: boolean): Promise<void> {
  const entry = ctx.activeEntry;
  const self = ctx.principal;
  if (entry === undefined || entry.verbName === undefined || self === undefined) {
    settleActiveVerb(ctx);
    return;
  }
  let outcome: DispatchOutcome;
  try {
    outcome = await ctx.dispatcher.execute({
      principal: self,
      verb: entry.verbName,
      args: entry.args,
      connectionLost: ctx.lifetime.signal,
    });
  } catch (error) {
    failActiveVerb(ctx, error, isStreamVerb);
    return;
  }
  // Ownership is recorded before the ack is queued: an encode-triggered destroy still stamps.
  if (outcome.kind === "spawned" && outcome.episode !== undefined) {
    ctx.ownedEpisodes.push(outcome.episode);
  }
  if (ctx.isEnded || ctx.hasReleased) {
    // The verb outlived its connection (a spawn awaiting admission). The release already
    // stamped the generations it knew, so a late spawn's generation is stamped now, on
    // completion, first-stamp-wins like the rest (`SocketServer.kt:1193-1206,1629-1641`). A
    // write that finished after the release left a marker the release could not forget yet.
    stampOwnedEpisodes(ctx);
    returnUnanswered(outcome);
    try {
      releaseAttribution(ctx, self);
    } catch (error) {
      ctx.logger.warn("releasing attribution after late verb threw", { error });
    }
    settleActiveVerb(ctx);
    return;
  }
  try {
    answerOutcome(ctx, outcome, isStreamVerb);
  } catch (error) {
    failActiveVerb(ctx, error, isStreamVerb);
  }
}
