import type { PipeTarget } from "#kernel/pipe-target.ts";
import type { PipeMessage, PipeState } from "./pipe-queue-state.service.ts";
import type { PipeMark, PipeWrite } from "./pipe-session.port.ts";
import { emitStored, refuse } from "./turn-queue-answers.service.ts";
import { keep, keepOrLog } from "./turn-queue-store.service.ts";

const ENTRY_FAILED = "entry-failed";
const NO_PIPE_INBOX = "no-pipe-inbox";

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

function unwritten(written: Exclude<PipeWrite, { readonly settleMs: number }>): {
  readonly reason: string;
  readonly detail?: string | undefined;
} {
  if (written.kind === "notTaken") {
    return { reason: ENTRY_FAILED, detail: written.reason };
  }
  return { reason: NO_PIPE_INBOX, detail: "the program's profile names no pipeInbox lines" };
}

/** The messages waiting to go, those sent ahead first, then as they came. */
function waitingOrder(state: PipeState): PipeMessage[] {
  const waiting = state.messages.filter((message) => message.phase === "waiting");
  return [...waiting.filter((message) => message.isNow), ...waiting.filter((message) => !message.isNow)];
}

function errorReason(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return "pipe send raised an error";
}

function settleSend(state: PipeState, message: PipeMessage, written: PipeWrite): boolean {
  const asker = message.nowAsker;
  message.nowAsker = undefined;
  if (written.kind === "written" || written.kind === "unconfirmed") {
    message.phase = "inSession";
    message.write = written.kind;
    message.unconfirmedUntil = undefined;
    message.queuedAfterMs = written.queuedAfterMs;
    if (written.kind === "unconfirmed") {
      message.unconfirmedUntil = state.clock.now() + written.settleMs;
    }
    keepOrLog(state, message);
    asker?.answer({ now: message.id, receipt: "done" });
    return true;
  }
  const why = unwritten(written);
  const isStored = refuse(state, message, why);
  if (isStored) {
    message.phase = "done";
  } else {
    message.phase = "waiting";
  }
  asker?.answer({ now: message.id, receipt: "refused", ...why });
  return isStored;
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

/** Persist the handed mark and first entering receipt before offering a line (doc 35 section 4). */
function markHanded(state: PipeState, message: PipeMessage, mark: PipeMark): boolean {
  const before = {
    phase: message.phase,
    status: message.status,
    write: message.write,
    handedAt: message.handedAt,
  };
  message.phase = "sending";
  message.status = "entering";
  message.write = "handed";
  message.handedAt = mark;
  try {
    if (message.answers.some((answer) => answer.receipt === "entering")) {
      keep(state, message);
    } else {
      emitStored(state, message, { id: message.id, receipt: "entering" });
    }
    return true;
  } catch (error) {
    Object.assign(message, before);
    state.logger.error("the turn inbox could not store a line's mark, so it was not handed over", {
      seat: state.seat,
      id: message.id,
      error,
    });
    return false;
  }
}

/** Resolves the target a message belongs to, waiting for its replacement generation to name one. */
function resolveTarget(state: PipeState, message: PipeMessage): "ready" | "waiting" | "gone" {
  if (message.target !== undefined) {
    return "ready";
  }
  if (message.targetGeneration !== undefined) {
    const resolved = state.session.targetForGeneration?.(state.seat, message.targetGeneration);
    if (resolved === undefined || resolved.kind === "waiting") {
      return "waiting";
    }
    if (resolved.kind === "gone") {
      return "gone";
    }
    message.target = resolved.target;
    message.targetGeneration = undefined;
    return "ready";
  }
  message.target = state.session.target?.(state.seat);
  return "ready";
}

function refuseWaitingTarget(state: PipeState, message: PipeMessage): boolean {
  const refusal = state.session.launcherRefusal?.(state.seat);
  if (refusal === undefined) {
    return false;
  }
  return settleSend(state, message, { kind: "notTaken", reason: refusal.reason });
}

async function sendOne(state: PipeState, message: PipeMessage): Promise<boolean> {
  const resolved = resolveTarget(state, message);
  if (resolved === "waiting") {
    return refuseWaitingTarget(state, message);
  }
  if (resolved === "gone") {
    return settleSend(state, message, { kind: "notTaken", reason: "the original pipe program was replaced" });
  }
  const { target } = message;
  let { mark } = state;
  if (mark === undefined || target !== undefined) {
    mark = state.session.mark(state.seat);
  }
  state.mark ??= mark;
  if (!markHanded(state, message, mark)) {
    return false;
  }
  const line = {
    text: message.text,
    uuid: message.uuid,
    isNow: message.isNow,
    isProgram: message.isProgram,
    ...(target !== undefined && { target }),
  };
  let written: PipeWrite;
  try {
    written = await serially(state, () =>
      writeWhileCurrent(state, () => state.session.send(state.seat, line)),
    );
  } catch (error) {
    state.logger.error("pipe inbox send raised an error", {
      seat: state.seat,
      id: message.id,
      error,
    });
    if (state.isEnded || state.isCurrent?.() === false || message.phase !== "sending") {
      return true;
    }
    return settleSend(state, message, { kind: "notTaken", reason: errorReason(error) });
  }
  if (state.isEnded || state.isCurrent?.() === false || message.phase !== "sending") {
    // The seat ended while the line went in, and the message was answered then.
    return true;
  }
  const isSettled = settleSend(state, message, written);
  if (message.isNow && (written.kind === "written" || written.kind === "unconfirmed")) {
    await detachRunning(state, message.target);
  }
  return isSettled;
}

export { sendOne, serially, unwritten, waitingOrder, writeWhileCurrent };
