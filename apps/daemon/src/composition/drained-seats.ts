import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { createRecoveryRetry } from "#features/daemon/recovery-retry.service.ts";
import type { DrainedSeats } from "#features/daemon/seat-fleet.port.ts";
import type { SeatRecoveryRepository } from "#features/daemon/seat-recovery.repository.ts";
import type { DeclarationsService } from "#features/declarations/declarations.service.ts";
import { CONVERSATION_UNASKED } from "#features/declarations/declarations-drained.service.ts";
import type { DrainedStep, UnresumedSeat } from "#features/declarations/declarations-verbs.types.ts";
import type { EpisodeRepository } from "#features/seats/episode.repository.ts";
import type { Clock } from "#kernel/clock.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { DaemonConfig } from "./daemon-config.ts";

/*
 * The resume of the seats a graceful stop ended. The daemon asks for it once it serves after a run that ended
 * gracefully or whose stop was the user manager's, and the seats ask for it when a terminal holder that stopped
 * gracefully, and stopped every seat with it, is replaced by a new one. The seats are the ones whose newest episode
 * a drain stamped since, and after the user manager's stop also the ones anything but a kill or a failed spawn ended
 * since it began. Each resumes in its own session.
 *
 * With `SEATD_RESUME_AFTER_DRAIN` off, the default, no conversation comes back unasked and everything else does:
 * a seat whose harness resumes a session, or wakes a started seat with a text, stays stopped, is named in the log,
 * and its pending restoration is cancelled. A cancellation stays as a tombstone that a later enqueue does not bring
 * back, so a later start with the setting on never resumes the seat from this older stop, also when that stop was
 * inside the run before it (a holder's graceful stop under a running daemon), which the next daemon lists again. An
 * explicit start or resume clears the tombstone, and from then on the seat is restored like any other. A program or
 * a shell, which the daemon types nothing to, restarts from its declaration as with the setting on.
 *
 * Whatever the setting, a seat whose newest run recorded its Done is cancelled like a killed one: that run ended its
 * work and was stopping when the drain or the reboot caught it, and a restart would hold a slot it never frees.
 */

const LEFT_OFF: string = `${SEATD_VARIABLE.resumeAfterDrain.current} is off; the seats with a conversation stay stopped`;

/** The seats the drained ones name, each once: the ones a drain stamped first, then the rest the stop ended. */
function seatsOf(episodes: DrainedSeatsDeps["episodes"], drained: DrainedSeats): readonly SeatName[] {
  const shutDown = episodes.listShutDownSince(drained.since);
  if (drained.isNewBoot === true) {
    return [...new Set([...shutDown, ...episodes.listRebootableSince(drained.since)])];
  }
  if (drained.endedSince === undefined) {
    return shutDown;
  }
  return [...new Set([...shutDown, ...episodes.listEndedSince(drained.endedSince)])];
}

/** The seats one kind of step left stopped, each with its reason. */
function unresumedOf(steps: readonly DrainedStep[], kind: "skipped" | "failed"): readonly UnresumedSeat[] {
  return steps.flatMap((step) => {
    if (step.kind === kind) {
      return [step.unresumed];
    }
    return [];
  });
}

/** The seats that resumed in their own sessions. */
function resumedOf(steps: readonly DrainedStep[]): readonly SeatName[] {
  return steps.flatMap((step) => {
    if (step.kind === "resumed") {
      return [step.resumed.seat];
    }
    return [];
  });
}

async function resumeOnce(deps: DrainedSeatsDeps): Promise<boolean> {
  const hasScopeCleanup = await deps.cleanupRecoveryScopes();
  const seats = deps.recovery.list();
  if (seats.length === 0) {
    return hasScopeCleanup;
  }
  const canResumeConversations = deps.setting === "on";
  const steps = await seats.reduce<Promise<readonly DrainedStep[]>>(async (earlier, seat) => {
    const completed = await earlier;
    if (!(deps.isReady() && needsRestoration(deps, seat))) {
      return completed;
    }
    const step = await deps.declarations.resumeAfterDrain(seat, {
      recoveryAttempt: deps.newAttempt(),
      canResumeConversations,
    });
    await acknowledge(deps, step);
    return [...completed, step];
  }, Promise.resolve([]));
  const left = unresumedOf(steps, "skipped");
  const unasked = left.filter((each) => each.reason === CONVERSATION_UNASKED).map((each) => each.seat);
  if (unasked.length > 0) {
    deps.logger.info(LEFT_OFF, { seats: unasked });
  }
  const resumed = resumedOf(steps);
  const skipped = left.filter((each) => each.reason !== CONVERSATION_UNASKED);
  const failed = unresumedOf(steps, "failed");
  if (failed.length > 0) {
    deps.logger.warn("resumed the seats the graceful stop ended, but not all of them", {
      resumed,
      skipped,
      failed,
    });
  } else if (canResumeConversations || resumed.length + skipped.length > 0) {
    // With the setting off, a start that only left conversations stopped resumed nothing and says nothing more.
    deps.logger.info("resumed the seats the graceful stop ended", { resumed, skipped, failed });
  }
  return deps.recovery.list().length > 0 || deps.recovery.listCancelledScopes().length > 0;
}

function needsRestoration(deps: DrainedSeatsDeps, seat: SeatName): boolean {
  if (!deps.recovery.list().includes(seat)) {
    return false;
  }
  const latestEnd = deps.episodes.latestOf(seat)?.terminal?.reason;
  if (latestEnd === "natural") {
    deps.recovery.remove(seat);
    return false;
  }
  // A run that recorded its Done was stopping, and its seat will not say Done again: like a kill, it stays stopped
  // until it is started explicitly.
  if (latestEnd === "killed" || deps.hasRecordedDone(seat)) {
    deps.recovery.cancel(seat);
    return false;
  }
  return true;
}

/** Settles the seat's pending restoration by what its resume came to. A failed one stays pending. */
async function acknowledge(deps: DrainedSeatsDeps, step: DrainedStep): Promise<void> {
  if (step.kind === "failed") {
    return;
  }
  if (step.kind === "resumed") {
    const { seat, pid } = step.resumed;
    if (deps.recovery.list().includes(seat)) {
      deps.recovery.remove(seat);
    } else {
      await deps.cancelLaunched(seat, pid);
    }
    return;
  }
  const { seat, reason } = step.unresumed;
  if (reason === CONVERSATION_UNASKED) {
    // Cancelled, not removed: the next daemon lists the same stop again when it was inside this run.
    deps.recovery.cancel(seat);
  } else if (
    reason === "already running" ||
    reason === "not declared" ||
    reason === "no session of its own is recorded"
  ) {
    deps.recovery.remove(seat);
  }
}

/** Resumes the seats the drained ones name. It never rejects. */
export interface ResumeDrained {
  (drained: DrainedSeats): Promise<void>;
  prepare(drained: DrainedSeats | undefined): void;
  /** Resumes what is still to be restored, from this start's stop or an earlier one's. */
  pending(): Promise<void>;
  settled(): Promise<void>;
  stop(): void;
}

/** What the resume reads and drives: the setting, the episodes the drain stamped, and the declarations. */
export interface DrainedSeatsDeps {
  readonly setting: DaemonConfig["resumeAfterDrain"];
  readonly episodes: Pick<
    EpisodeRepository,
    "listShutDownSince" | "listEndedSince" | "listRebootableSince" | "latestOf"
  >;
  readonly declarations: Pick<DeclarationsService, "resumeAfterDrain">;
  readonly logger: Logger;
  readonly recovery: SeatRecoveryRepository;
  readonly clock: Clock;
  isReady(): boolean;
  /** Whether the seat's newest run recorded its Done (docs/architecture.md, "A seat's own Done"). */
  hasRecordedDone(seat: SeatName): boolean;
  newAttempt(): string;
  cleanupRecoveryScopes(): Promise<boolean>;
  cancelLaunched(seat: SeatName, pid: number): Promise<void>;
}

/**
 * The resume, one at a time: a second ask waits for the first, so a seat is never resumed twice at once.
 * A resume that throws is logged and never reaches the caller, which runs it in the background.
 */
export function createDrainedSeatsResume(deps: DrainedSeatsDeps): ResumeDrained {
  const retry = createRecoveryRetry({ ...deps, attempt: (): Promise<boolean> => resumeOnce(deps) });
  const prepare = (drained: DrainedSeats | undefined): void => {
    if (drained === undefined) {
      return;
    }
    deps.recovery.enqueue(seatsOf(deps.episodes, drained));
  };
  return Object.assign(
    (drained: DrainedSeats): Promise<void> => {
      prepare(drained);
      return retry.run();
    },
    { prepare, pending: retry.run, settled: retry.settled, stop: retry.stop },
  );
}
