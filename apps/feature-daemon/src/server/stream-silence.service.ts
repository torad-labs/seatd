import { buildSilenceEventFrame } from "@seatd/protocol/seat-silence";
import type { StatusFailure, StatusResult } from "#features/status/status.types.ts";
import type { Result } from "#kernel/result.ts";
import type { ConnectionContext, SeatStream, SilenceWatch } from "./connection-context.types.ts";
import { enqueueUncounted } from "./outbound-queue.service.ts";

/*
 * A subscriber's silence watch (`subscribe` with `silentForMs`, behind `silent-for`). The seat's screen keeps when its
 * program last drew; the watch reads that, never the output itself, so a seat that prints costs it nothing per chunk.
 * One timer runs per watch, set for the moment the seat would have been quiet long enough: when it fires early because
 * the seat drew since, it is set again for the rest. Once the seat is silent, and its process still runs, the
 * subscriber is sent `silent`, with the process evidence `status` reports, and the timer stops. The watch then follows
 * the screen's revision instead, which moves on every chunk the screen is fed whatever the subscriber's own output
 * events do (a subscriber that stopped reading drops those), and once the seat has drawn since, the subscriber is sent
 * `resumed` and the watch starts over. Silence counts from the seat's last draw, or from its screen's opening when it
 * has drawn nothing, so a subscriber that arrives after a seat went quiet hears it at once.
 *
 * Both events bypass the drop a stalled subscriber's output takes: they are rare, and a supervisor must not miss one.
 */

/** One subscriber's watch, with the connection and stream it belongs to. */
interface WatchTarget {
  readonly ctx: ConnectionContext;
  readonly stream: SeatStream;
  readonly watch: SilenceWatch;
}

interface QuietMarks {
  /** When the seat last drew, or its screen opened when it never has. */
  readonly since: number;
  readonly lastOutputAt: number | null;
}

function quietMarksOf(target: WatchTarget): QuietMarks | undefined {
  const activity = target.ctx.features.screens.activityOf(target.stream.seat);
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

/** The stream still carries this watch on a live connection. */
function isWatching(target: WatchTarget): boolean {
  const { ctx, stream, watch } = target;
  return !(ctx.isEnded || ctx.hasReleased || stream.isGone) && stream.silence === watch;
}

function arm(target: WatchTarget, delayMs: number): void {
  const { ctx, watch } = target;
  if (watch.timer !== undefined) {
    ctx.clock.clearTimer(watch.timer);
  }
  watch.timer = ctx.clock.setTimer(delayMs, (): void => {
    watch.timer = undefined;
    check(target);
  });
}

/** The draw that ends the silence that began at `silentSince`, or undefined while the seat has not drawn since. */
function drawSince(target: WatchTarget, silentSince: number): number | undefined {
  const lastOutputAt = quietMarksOf(target)?.lastOutputAt ?? null;
  // The revision also moves without a draw, as a resize moves it: the seat is then still silent.
  if (lastOutputAt === null || lastOutputAt <= silentSince) {
    return undefined;
  }
  return lastOutputAt;
}

/** The seat drew since it was reported silent: the subscriber is told it resumed, and the watch starts over. */
function resume(target: WatchTarget, silentSince: number): void {
  const { ctx, stream, watch } = target;
  if (!isWatching(target) || watch.silentSince !== silentSince) {
    return;
  }
  const drewAt = drawSince(target, silentSince);
  if (drewAt === undefined) {
    return;
  }
  watch.unwatch?.();
  watch.unwatch = undefined;
  watch.silentSince = undefined;
  enqueueUncounted(ctx, {
    stream,
    payload: buildSilenceEventFrame({
      kind: "resumed",
      seat: stream.label,
      silentForMs: drewAt - silentSince,
      lastOutputAt: drewAt,
    }),
  });
  // Queuing the frame can end the connection; a watch it ended arms nothing.
  if (isWatching(target)) {
    arm(target, watch.silentForMs);
  }
}

function reportSilent(target: WatchTarget, options: { marks: QuietMarks; evidence: SilenceEvidence }): void {
  const { ctx, stream, watch } = target;
  const { marks, evidence } = options;
  const { since } = marks;
  watch.silentSince = since;
  watch.unwatch = ctx.features.screens.watchRevision(stream.seat, (): void => resume(target, since));
  enqueueUncounted(ctx, {
    stream,
    payload: buildSilenceEventFrame({
      kind: "silent",
      seat: stream.label,
      silentForMs: ctx.clock.now() - since,
      lastOutputAt: marks.lastOutputAt,
      ...evidence,
    }),
  });
}

async function announce(target: WatchTarget): Promise<void> {
  const { ctx, stream, watch } = target;
  watch.isAnnouncing = true;
  let evidence: SilenceEvidence = NO_EVIDENCE;
  try {
    evidence = evidenceOf(await ctx.features.status.status(stream.seat));
  } catch (error) {
    ctx.logger.warn("reading a silent seat's evidence threw", { error });
  } finally {
    watch.isAnnouncing = false;
  }
  // A seat whose process ended is not silent but dead: its screen can outlive it (`--remain-on-exit`).
  if (!(isWatching(target) && ctx.features.seats.isAlive(stream.seat))) {
    return;
  }
  // The seat may have drawn while its status was read: then it was not silent after all.
  const marks = quietMarksOf(target);
  if (marks === undefined) {
    return;
  }
  const quietMs = ctx.clock.now() - marks.since;
  if (quietMs < watch.silentForMs) {
    arm(target, watch.silentForMs - Math.max(0, quietMs));
    return;
  }
  reportSilent(target, { marks, evidence });
}

function check(target: WatchTarget): void {
  const { ctx, stream, watch } = target;
  if (!isWatching(target) || watch.isAnnouncing || watch.silentSince !== undefined) {
    return;
  }
  const marks = quietMarksOf(target);
  if (marks === undefined || !ctx.features.seats.isAlive(stream.seat)) {
    // No screen, or no process: the seat has ended, and its exit, when the stream carries one, ends the stream.
    return;
  }
  // A clock stepped back puts the draw in the future; the threshold is then counted from now.
  const quietMs = Math.max(0, ctx.clock.now() - marks.since);
  if (quietMs < watch.silentForMs) {
    arm(target, watch.silentForMs - quietMs);
    return;
  }
  announce(target).catch((error: unknown) => {
    ctx.logger.warn("announcing a silent seat threw", { error });
  });
}

function stop(ctx: ConnectionContext, stream: SeatStream): void {
  const watch = stream.silence;
  stream.silence = undefined;
  if (watch === undefined) {
    return;
  }
  if (watch.timer !== undefined) {
    ctx.clock.clearTimer(watch.timer);
    watch.timer = undefined;
  }
  watch.unwatch?.();
  watch.unwatch = undefined;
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
    unwatch: undefined,
  };
  stream.silence = watch;
  stream.disposeObserver = (): void => stop(ctx, stream);
  check({ ctx, stream, watch });
}
