import { type PipeTarget, samePipeTarget } from "#kernel/pipe-target.ts";
import { look } from "./pipe-queue-look.service.ts";
import type { PipeMessage, PipeState } from "./pipe-queue-state.service.ts";
import type { PipeWrite } from "./pipe-session.port.ts";
import { isQueueActive } from "./turn-queue-marks.service.ts";

/** Runs one write after every write before it: the launcher takes one line of a seat at a time. */
function serially<Answer>(state: PipeState, write: () => Promise<Answer>): Promise<Answer> {
  const written = state.writing.then(write);
  state.writing = Promise.allSettled([written]);
  return written;
}

function writeWhileCurrent(state: PipeState, write: () => Promise<PipeWrite>): Promise<PipeWrite> {
  if (!isQueueActive(state)) {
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

/** Re-read inside the write lane. A tool may have finished and the promoted prompt may already be running. */
async function interruptQueued(state: PipeState, message: PipeMessage): Promise<void> {
  await serially(state, async () => {
    if (!isQueueActive(state)) {
      return;
    }
    look(state);
    if (
      message.phase !== "inSession" ||
      !samePipeTarget(state.session.target?.(state.seat), message.target)
    ) {
      return;
    }
    const written = await state.session.interrupt(state.seat);
    message.shouldInterrupt = written.kind === "notTaken" && written.wait !== undefined;
  });
}

/** An outstanding interrupt never writes the user's words again. */
async function advanceQueuedNow(state: PipeState): Promise<void> {
  if (!state.messages.some((message) => message.shouldInterrupt && message.phase === "inSession")) {
    return;
  }
  look(state);
  const next = state.messages.filter((message) => message.phase === "inSession" && message.shouldInterrupt);
  await Promise.all(
    next.map(async (message: PipeMessage): Promise<void> => {
      if (
        !isQueueActive(state) ||
        message.phase !== "inSession" ||
        !samePipeTarget(state.session.target?.(state.seat), message.target)
      ) {
        return;
      }
      await detachRunning(state, message.target);
      await interruptQueued(state, message);
      const asker = message.nowAsker;
      message.nowAsker = undefined;
      asker?.answer({ now: message.id, receipt: "done" });
    }),
  );
}

/** A native dequeue names no UUID. Only one withdrawal can own that observation window. */
function nativePredecessor(state: PipeState, message: PipeMessage): PipeMessage | undefined {
  if (message.phase === "cancelling" || message.target?.cancelScope !== undefined) {
    return undefined;
  }
  return state.messages.find(
    (other) => other.phase === "cancelling" && other.target?.cancelScope === undefined,
  );
}

export { advanceQueuedNow, detachRunning, nativePredecessor, serially, writeWhileCurrent };
