import { type PipeTarget, samePipeTarget } from "#kernel/pipe-target.ts";
import { judge } from "./pipe-queue-session.service.ts";
import type { PipeMessage, PipeState } from "./pipe-queue-state.service.ts";
import type { PipeRead } from "./pipe-session.port.ts";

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
 * Whether the launcher has not asked for input since this daemon started, and may yet within the first poll's window:
 * until it asks, a restarted daemon knows no launcher's child.
 */
function isLauncherUnheard(state: PipeState): boolean {
  return state.session.isReady?.(state.seat) === false && state.clock.monotonicMs() < state.launcherWaitUntil;
}

/**
 * Whether the program its line went to was replaced. For a line restored in the session, an unknown target is not
 * yet a replaced one while the launcher is unheard; once it has asked and names no child, or another, it is.
 */
function isTargetLost(
  state: PipeState,
  message: PipeMessage,
  now: { readonly target: PipeTarget | undefined; readonly isPending: boolean },
): boolean {
  if (now.isPending || samePipeTarget(now.target, message.target)) {
    return false;
  }
  return !(message.isRestoredInSession && now.target === undefined && isLauncherUnheard(state));
}

/**
 * A line restored in the session is read once from its own mark, by its uuid alone, so another line's mark cannot
 * hide what it shows and words of the session's own cannot stand in for it. After that it is read with the others.
 */
function evidenceFor(
  state: PipeState,
  message: PipeMessage,
  outcome: { readonly read: PipeRead; readonly hasLostTarget: boolean },
): PipeRead {
  const { handedAt, uuid } = message;
  if (message.shouldReadFromOwnMark && handedAt !== undefined) {
    message.shouldReadFromOwnMark = false;
    return state.session.read(state.seat, {
      from: handedAt,
      uuids: [uuid],
      texts: [message.text],
      uuidOnly: [uuid],
    });
  }
  return readForMessage(state, message, outcome);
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
  const read = state.session.read(state.seat, {
    from: state.mark ?? state.session.mark(state.seat),
    uuids: open.map((message) => message.uuid),
    texts: open.map((message) => message.text),
    uuidOnly: open
      .filter(
        (message) =>
          message.target?.cancelScope !== undefined || message.isRestoredInSession || lost.includes(message),
      )
      .map((message) => message.uuid),
  });
  state.mark = read.mark;
  for (const message of open) {
    const hasLostTarget = lost.includes(message);
    judge(state, message, { read: evidenceFor(state, message, { read, hasLostTarget }), hasLostTarget });
  }
}

export { look };
