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
 * Whether the program its line went to was replaced. A restarted daemon knows no launcher's child until the launcher
 * next asks for input, so for a line restored in the session, an unknown target is not yet a replaced one.
 */
function isTargetLost(
  message: PipeMessage,
  now: { readonly target: PipeTarget | undefined; readonly isPending: boolean },
): boolean {
  if (now.isPending || samePipeTarget(now.target, message.target)) {
    return false;
  }
  return !(message.isRestoredInSession && now.target === undefined);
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
  const lost = open.filter((message) => isTargetLost(message, { target, isPending }));
  const read = state.session.read(state.seat, {
    from: state.mark ?? state.session.mark(state.seat),
    uuids: open.map((message) => message.uuid),
    texts: open.map((message) => message.text),
    uuidOnly: open
      .filter((message) => message.target?.cancelScope !== undefined || lost.includes(message))
      .map((message) => message.uuid),
  });
  state.mark = read.mark;
  for (const message of open) {
    const hasLostTarget = lost.includes(message);
    const evidence = readForMessage(state, message, { read, hasLostTarget });
    judge(state, message, { read: evidence, hasLostTarget });
  }
}

export { look };
