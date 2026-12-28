import { type PipeTarget, samePipeTarget } from "#kernel/pipe-target.ts";
import type { PipeMessage, PipeState } from "./pipe-queue-state.service.ts";
import type { PipeWrite } from "./pipe-session.port.ts";

/** Runs one write after every write before it: the launcher takes one line of a seat at a time. */
function serially<Answer>(state: PipeState, write: () => Promise<Answer>): Promise<Answer> {
  const before = state.writing;
  let release = (): void => undefined;
  state.writing = new Promise<void>((resolve) => {
    release = resolve;
  });
  return before.then(async () => {
    try {
      return await write();
    } finally {
      release();
    }
  });
}

function writeWhileCurrent(state: PipeState, write: () => Promise<PipeWrite>): Promise<PipeWrite> {
  if (state.isEnded || state.isCurrent?.() === false) {
    return Promise.resolve({ kind: "notTaken", reason: "the queue no longer drives this seat" });
  }
  return write();
}

/** After Send now, move any remaining foreground tools the profile knows how to detach. */
async function detachRunning(state: PipeState, target: PipeTarget | undefined): Promise<void> {
  const toolUses = state.session.running(state.seat, { target });
  const written = await Promise.all(
    toolUses.map((toolUse) =>
      serially(state, () =>
        writeWhileCurrent(state, () => state.session.detach(state.seat, toolUse, { target })),
      ).catch((error: unknown): undefined => {
        state.logger.warn("pipe inbox detach raised an error", { seat: state.seat, toolUse, error });
      }),
    ),
  );
  for (const [index, toolUse] of toolUses.entries()) {
    state.logger.info("pipe inbox moved a running tool to the background", {
      seat: state.seat,
      toolUse,
      written: written[index]?.kind,
    });
  }
}

async function advanceOneQueuedNow(state: PipeState, message: PipeMessage): Promise<void> {
  await detachRunning(state, message.target);
  if (
    !state.isEnded &&
    state.isCurrent?.() !== false &&
    message.phase === "inSession" &&
    samePipeTarget(state.session.target?.(state.seat), message.target)
  ) {
    await serially(state, () => writeWhileCurrent(state, () => state.session.interrupt(state.seat))).catch(
      (error: unknown): void => {
        state.logger.warn("pipe inbox interrupt raised an error", { seat: state.seat, error });
      },
    );
  }
  if (!state.isEnded && state.isCurrent?.() !== false) {
    const asker = message.nowAsker;
    message.nowAsker = undefined;
    asker?.answer({ now: message.id, receipt: "done" });
  }
}

/** Interrupts the running turn and detaches open tools so an unwithdrawn queued Send now runs next. */
async function advanceQueuedNow(state: PipeState): Promise<void> {
  if (state.isEnded || state.isCurrent?.() === false) {
    return;
  }
  const next = state.messages.find(
    (message) => message.phase === "inSession" && message.nowAsker !== undefined,
  );
  if (next === undefined) {
    return;
  }
  await advanceOneQueuedNow(state, next);
  await advanceQueuedNow(state);
}

export { advanceQueuedNow, detachRunning, serially, writeWhileCurrent };
