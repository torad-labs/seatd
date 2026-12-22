/*
 * Whether a managed launch that asked for it is started again once its episode is lost, and when. The states are
 * `armed` while an episode is thought to run, `waiting` from its loss until the next start, and `ended`, which is final.
 */

/** The wire's `ManagedRestore` (`@seatd/protocol/managed-restore.types`). */
type Restore = Readonly<{
  state: "armed" | "waiting" | "ended";
  starts: number;
  limit: number;
  reason?: string;
}>;

/** Starts in a row without progress, the first one included, after which a loss ends the launch. */
const MAX_STARTS = 3;
const FIRST_WAIT_MS = 2000;
const WAIT_GROWTH = 4;

/** What became of an episode that ended. */
type Loss =
  | { readonly kind: "finished" }
  /** Somebody stopped its seat. */
  | { readonly kind: "stopped" }
  /** The session said Done. */
  | { readonly kind: "done" }
  /** The launch's first start was refused before anything ran, as the launch's reply says. */
  | { readonly kind: "refused"; readonly reason: string }
  | { readonly kind: "lost"; readonly reason: string };

const ARMED: Restore = { state: "armed", starts: 0, limit: MAX_STARTS };

function ended(restore: Restore, reason: string): Restore {
  if (restore.state === "ended") {
    return restore;
  }
  return { ...restore, state: "ended", reason };
}
function waiting(restore: Restore, reason: string): Restore {
  if (restore.state === "ended") {
    return restore;
  }
  return { ...restore, state: "waiting", reason };
}
/** What a loss makes of a launch. Only an armed one is judged: a waiting one has been. */
function afterLoss(restore: Restore, loss: Loss): Restore {
  if (restore.state !== "armed") {
    return restore;
  }
  switch (loss.kind) {
    case "finished":
      return ended(restore, "its program finished");
    case "stopped":
      return ended(restore, "its seat was stopped");
    case "done":
      return ended(restore, "its session said Done");
    case "refused":
      return ended(restore, loss.reason);
    default:
      if (restore.starts >= restore.limit) {
        return ended(
          restore,
          `started ${restore.starts} times in a row without progress; the last time, ${loss.reason}`,
        );
      }
      return waiting(restore, loss.reason);
  }
}
/** An episode of the launch is about to run. */
function begun(restore: Restore): Restore {
  return { state: "armed", starts: restore.starts + 1, limit: restore.limit };
}
/** The next episode, before anything of it runs. */
function reserved({ starts, limit }: Restore): Restore {
  return { state: "armed", starts, limit };
}
function progressed(restore: Restore): Restore {
  return { ...restore, starts: 0 };
}

/**
 * Whether the next start is due. The wait counts from the last start, so that a program which ran for long comes back at
 * once and one that fails at once does not use its starts up in a moment. A clock set back holds nothing up.
 */
function isDue(
  restore: Restore,
  { startedAt, now }: { readonly startedAt: number | undefined; readonly now: number },
): boolean {
  if (startedAt === undefined || restore.starts === 0 || startedAt > now) {
    return true;
  }
  return now - startedAt >= FIRST_WAIT_MS * WAIT_GROWTH ** (restore.starts - 1);
}

export { ARMED, afterLoss, begun, ended, isDue, type Loss, MAX_STARTS, progressed, reserved, waiting };
