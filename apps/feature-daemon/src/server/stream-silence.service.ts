import { buildSilenceEventFrame } from "@seatd/protocol/seat-silence";
import type { StatusFailure, StatusResult } from "#features/status/status.types.ts";
import type { Result } from "#kernel/result.ts";
import type { ConnectionContext, SeatStream, SilenceWatch } from "./connection-context.types.ts";
import { enqueueUncounted } from "./outbound-queue.service.ts";

/*
 * A subscriber's silence watch (`subscribe` with `silentForMs`, behind `silent-for`). The seat's screen keeps when its
 * program last drew; the watch reads that, never the output itself, so a seat that prints costs it nothing per chunk.
 * One timer runs per watch, set for the moment the seat would have been quiet long enough: when it fires early because
 * the seat drew since, it is set again for the rest. Once the seat is silent the subscriber is sent `silent`, with the
 * process evidence `status` reports, and the timer stops until the seat draws again, when the subscriber is sent
 * `resumed` and the watch starts over. Silence counts from the seat's last draw, or from its screen's opening when it
 * has drawn nothing, so a subscriber that arrives after a seat went quiet hears it at once.
 *
 * Both events bypass the drop a stalled subscriber's output takes: they are rare, and a supervisor must not miss one.
 */

interface QuietMarks {
  /** When the seat last drew, or its screen opened when it never has. */
  readonly since: number;
  readonly lastOutputAt: number | null;
}

function quietMarksOf(ctx: ConnectionContext, stream: SeatStream): QuietMarks | undefined {
  const activity = ctx.features.screens.activityOf(stream.seat);
  if (activity === undefined) {
    return undefined;
  }
  return { since: activity.lastOutputAt ?? activity.openedAt, lastOutputAt: activity.lastOutputAt ?? null };
}

interface SilenceEvidence {
  readonly processCount: number | null;
  readonly cpuDeltaTicks: number | null;
}

const NO_EVIDENCE: SilenceEvidence = { processCount: null, cpuDeltaTicks: null };

/** What `status` last sampled of the seat's processes, as its own `activity.evidence` reports it. */
function evidenceOf(status: Result<StatusResult, StatusFailure>): SilenceEvidence {
  if (!status.ok) {
    return NO_EVIDENCE;
  }
  const sampled = status.value.activity?.evidence;
  if (sampled === undefined) {
    return NO_EVIDENCE;
  }
  return { processCount: sampled.processCount, cpuDeltaTicks: sampled.cpuDeltaTicks ?? null };
}

function isLive(ctx: ConnectionContext, stream: SeatStream): boolean {
  return !(ctx.isEnded || ctx.hasReleased || stream.isGone);
}

function arm(ctx: ConnectionContext, stream: SeatStream, watch: SilenceWatch, delayMs: number): void {
  if (watch.timer !== undefined) {
    ctx.clock.clearTimer(watch.timer);
  }
  watch.timer = ctx.clock.setTimer(delayMs, (): void => {
    watch.timer = undefined;
    check(ctx, stream, watch);
  });
}

async function announce(ctx: ConnectionContext, stream: SeatStream, watch: SilenceWatch): Promise<void> {
  watch.isAnnouncing = true;
  let evidence: SilenceEvidence = NO_EVIDENCE;
  try {
    evidence = evidenceOf(await ctx.features.status.status(stream.seat));
  } catch (error) {
    ctx.logger.warn("reading a silent seat's evidence threw", { error });
  } finally {
    watch.isAnnouncing = false;
  }
  if (!isLive(ctx, stream) || stream.silence !== watch) {
    return;
  }
  // The seat may have drawn while its status was read: then it was not silent after all.
  const marks = quietMarksOf(ctx, stream);
  if (marks === undefined) {
    return;
  }
  const quietMs = ctx.clock.now() - marks.since;
  if (quietMs < watch.silentForMs) {
    arm(ctx, stream, watch, watch.silentForMs - Math.max(0, quietMs));
    return;
  }
  watch.silentSince = marks.since;
  enqueueUncounted(ctx, {
    stream,
    payload: buildSilenceEventFrame({
      kind: "silent",
      seat: stream.label,
      silentForMs: quietMs,
      lastOutputAt: marks.lastOutputAt,
      ...evidence,
    }),
  });
}

function check(ctx: ConnectionContext, stream: SeatStream, watch: SilenceWatch): void {
  if (
    !isLive(ctx, stream) ||
    stream.silence !== watch ||
    watch.isAnnouncing ||
    watch.silentSince !== undefined
  ) {
    return;
  }
  const marks = quietMarksOf(ctx, stream);
  if (marks === undefined) {
    // No screen: the seat has ended, and its exit ends the stream.
    return;
  }
  // A clock stepped back puts the draw in the future; the threshold is then counted from now.
  const quietMs = Math.max(0, ctx.clock.now() - marks.since);
  if (quietMs < watch.silentForMs) {
    arm(ctx, stream, watch, watch.silentForMs - quietMs);
    return;
  }
  announce(ctx, stream, watch).catch((error: unknown) => {
    ctx.logger.warn("announcing a silent seat threw", { error });
  });
}

function stop(ctx: ConnectionContext, stream: SeatStream): void {
  const watch = stream.silence;
  if (watch?.timer !== undefined) {
    ctx.clock.clearTimer(watch.timer);
  }
  stream.silence = undefined;
}

/** Starts the subscriber's watch once its ack is queued. Removing the stream stops it. */
export function startSilenceWatch(
  ctx: ConnectionContext,
  stream: SeatStream,
  options: { readonly silentForMs: number },
): void {
  const watch: SilenceWatch = {
    silentForMs: options.silentForMs,
    timer: undefined,
    silentSince: undefined,
    isAnnouncing: false,
  };
  stream.silence = watch;
  stream.disposeObserver = (): void => stop(ctx, stream);
  check(ctx, stream, watch);
}

/** The seat drew: a subscriber told it was silent is told it resumed, and its watch starts over. */
export function noteStreamOutput(ctx: ConnectionContext, stream: SeatStream): void {
  const watch = stream.silence;
  if (watch?.silentSince === undefined) {
    return;
  }
  const now = ctx.clock.now();
  enqueueUncounted(ctx, {
    stream,
    payload: buildSilenceEventFrame({
      kind: "resumed",
      seat: stream.label,
      silentForMs: Math.max(0, now - watch.silentSince),
      lastOutputAt: now,
    }),
  });
  watch.silentSince = undefined;
  arm(ctx, stream, watch, watch.silentForMs);
}
