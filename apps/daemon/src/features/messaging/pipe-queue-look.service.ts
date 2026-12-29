import { type PipeTarget, samePipeTarget } from "#kernel/pipe-target.ts";
import { judge } from "./pipe-queue-session.service.ts";
import type { PipeMessage, PipeState } from "./pipe-queue-state.service.ts";
import type { PipeRead } from "./pipe-session.port.ts";
import type { TranscriptMark } from "./turn-inbox.types.ts";

/** If the active transcript moved during a swap, consume any last verdict in the original before closing the item. */
function readForMessage(
  state: PipeState,
  message: PipeMessage,
  outcome: { readonly read: PipeRead; readonly hasLostTarget: boolean },
): PipeRead {
  const { read, hasLostTarget } = outcome;
  const { handedAt, uuid } = message;
  if (
    hasLostTarget &&
    handedAt?.path !== undefined &&
    !read.started.has(uuid) &&
    !read.absorbed.has(uuid) &&
    !read.dropped.has(uuid) &&
    read.uncertain?.has(uuid) !== true
  ) {
    return state.session.read(state.seat, {
      from: handedAt,
      isPinnedToPath: true,
      uuids: [uuid],
      texts: [message.text],
      uuidOnly: [uuid],
    });
  }
  return read;
}

/**
 * Whether a restored line's launcher may still name the child it went to. Within the first poll's window, one that is
 * replacing its program or has not asked since the restart may; after it, only one replacing its program while it still
 * asks for input. A launcher that has stopped asking names no child again, so its line's program was replaced.
 */
function isLauncherAwaited(
  state: PipeState,
  now: { readonly target: PipeTarget | undefined; readonly isPending: boolean },
): boolean {
  const isUnheard = now.target === undefined && state.session.isReady?.(state.seat) === false;
  if (state.clock.monotonicMs() < state.launcherWaitUntil && (now.isPending || isUnheard)) {
    return true;
  }
  return now.isPending && state.session.launcherRefusal?.(state.seat) === undefined;
}

/** Whether the program its line went to was replaced: its target is another, or, for a restored line, none is coming. */
function isTargetLost(
  state: PipeState,
  message: PipeMessage,
  now: { readonly target: PipeTarget | undefined; readonly isPending: boolean },
): boolean {
  if (samePipeTarget(now.target, message.target)) {
    return false;
  }
  if (!message.isRestoredInSession) {
    return !now.isPending;
  }
  return !isLauncherAwaited(state, now);
}

/**
 * A restored line's read on its own cursor, by its uuid alone, so neither another line's mark nor a record half written
 * when the daemon looked can hide what it shows.
 */
function ownRead(state: PipeState, message: PipeMessage, ownMark: TranscriptMark): PipeRead {
  const { uuid } = message;
  const read = state.session.read(state.seat, {
    from: ownMark,
    uuids: [uuid],
    texts: [message.text],
    uuidOnly: [uuid],
  });
  message.ownMark = read.mark;
  return read;
}

function look(state: PipeState): void {
  const open = state.messages.filter(
    (message) => message.phase === "inSession" || message.phase === "cancelling",
  );
  if (open.length === 0) {
    state.mark = undefined;
    return;
  }
  const target = state.session.target?.(state.seat);
  const isPending = state.session.isTargetPending?.(state.seat) === true;
  const lost = open.filter((message) => isTargetLost(state, message, { target, isPending }));
  // Restored lines are read on their own cursors first, then everything since the shared mark with their uuids still
  // watched, uuid only: a record of theirs that lands between the reads is claimed by its uuid, never taken by words
  // for another line's, and the shared mark passes it only once its own read has seen it.
  const own = new Map<PipeMessage, PipeRead>();
  for (const message of open) {
    if (message.ownMark !== undefined) {
      own.set(message, ownRead(state, message, message.ownMark));
    }
  }
  const read = state.session.read(state.seat, {
    from: state.mark ?? state.session.mark(state.seat),
    uuids: open.map((message) => message.uuid),
    texts: open.map((message) => message.text),
    uuidOnly: open
      .filter(
        (message) => message.target?.cancelScope !== undefined || own.has(message) || lost.includes(message),
      )
      .map((message) => message.uuid),
  });
  state.mark = read.mark;
  for (const message of open) {
    const hasLostTarget = lost.includes(message);
    const evidence = readForMessage(state, message, { read: own.get(message) ?? read, hasLostTarget });
    judge(state, message, { read: evidence, hasLostTarget });
  }
}

export { look };
