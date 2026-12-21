import type { PipeTarget } from "#kernel/pipe-target.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type {
  PipeMark,
  PipeMessageLine,
  PipeRead,
  PipeSession,
  PipeWatch,
  PipeWrite,
} from "./pipe-session.port.ts";
import type {
  LauncherMode,
  PipeSessionMemoryControls,
  Queued,
  SessionState,
  WrittenLine,
} from "./pipe-session-memory.types.ts";

/*
 * A Claude Code session at the seam's edge, in memory, for the pipe inbox's tests: it keeps a queue as Claude Code
 * does under `--input-format stream-json` and writes what its transcript would show. An idle session starts a turn
 * on a message at once; a working one queues it, takes what waits into the turn at its next tool step, starts the
 * next waiting message when the turn ends, drops a queued message on a cancel, and runs a message sent at priority
 * now in place of the running turn. A message leaving the queue writes a bare dequeue, as 2.1.328 does, a message
 * entering it writes an enqueue that names no words, as 2.1.330 does for a prompt, and a tool use runs until it ends
 * or is moved to the background.
 */

type PipeSessionMemory = PipeSession & PipeSessionMemoryControls;

const MEMORY_SETTLE_MS = 2000;
const MEMORY_QUEUED_AFTER_MS = 500;
const MEMORY_PATH = "memory-transcript";

function wrote(state: SessionState): Exclude<PipeWrite, { readonly settleMs: number }> | undefined {
  if (!state.hasLines) {
    return { kind: "noLine" };
  }
  if (state.mode === "notTaken") {
    return { kind: "notTaken", reason: "the seat's launcher has never asked for input, so it carries none" };
  }
  return undefined;
}

function answerOf(state: SessionState): Extract<PipeWrite, { readonly settleMs: number }> {
  if (state.mode === "written") {
    return { kind: "written", settleMs: MEMORY_SETTLE_MS, queuedAfterMs: MEMORY_QUEUED_AFTER_MS };
  }
  return { kind: "unconfirmed", settleMs: MEMORY_SETTLE_MS, queuedAfterMs: MEMORY_QUEUED_AFTER_MS };
}

function startOn(state: SessionState, message: Queued): void {
  if (state.isDequeueShown) {
    state.facts.push({ kind: "dequeued" });
  }
  state.isWorking = true;
  state.facts.push({ kind: "started", uuid: message.uuid });
  state.ran.push(message.text);
}

function arrive(state: SessionState, message: PipeMessageLine): void {
  let text: string | undefined;
  if (state.isQueuedWordsShown) {
    ({ text } = message);
  }
  state.facts.push({ kind: "queued", text });
  if (!state.isWorking && state.isStartDelayed) {
    state.isStartDelayed = false;
    state.isWorking = true;
    state.delayedStart = message;
    return;
  }
  if (!state.isWorking || message.isNow) {
    startOn(state, message);
    return;
  }
  state.queue.push({ uuid: message.uuid, text: message.text });
}

function send(state: SessionState, message: PipeMessageLine): PipeWrite {
  const refusal = wrote(state);
  if (refusal !== undefined) {
    return refusal;
  }
  state.lines.push({ kind: "message", ...message });
  if (state.mode !== "unconfirmedLost") {
    arrive(state, message);
  }
  return answerOf(state);
}

function cancel(state: SessionState, uuid: string): PipeWrite {
  const refusal = wrote(state);
  if (refusal !== undefined) {
    return refusal;
  }
  state.lines.push({ kind: "cancel", uuid });
  const index = state.queue.findIndex((queued) => queued.uuid === uuid);
  if (index >= 0) {
    state.queue.splice(index, 1);
    if (state.isDequeueShown) {
      state.facts.push({ kind: "dequeued" });
    }
    if (state.isCancelRemovalShown) {
      state.facts.push({ kind: "dropped", uuid });
    }
  }
  return answerOf(state);
}

function detach(state: SessionState, toolUse: string): PipeWrite {
  const refusal = wrote(state);
  if (refusal !== undefined) {
    return refusal;
  }
  state.lines.push({ kind: "detach", toolUse });
  endTool(state, toolUse);
  return answerOf(state);
}

function endTool(state: SessionState, toolUse: string): void {
  const index = state.tools.indexOf(toolUse);
  if (index >= 0) {
    state.tools.splice(index, 1);
  }
}

function endTurn(state: SessionState): void {
  const next = state.queue.shift();
  if (next === undefined) {
    state.isWorking = false;
    return;
  }
  startOn(state, next);
}

function read(state: SessionState, watch: PipeWatch): PipeRead {
  const found = { started: new Set<string>(), absorbed: new Set<string>(), dropped: new Set<string>() };
  const queued = new Set<string>();
  let dequeued = 0;
  let queuedUnnamed = 0;
  for (const fact of state.facts.slice(watch.from.offset)) {
    if (fact.kind === "dequeued") {
      dequeued += 1;
    } else if (fact.kind === "queued") {
      if (fact.text === undefined) {
        queuedUnnamed += 1;
      } else if (watch.texts.includes(fact.text)) {
        queued.add(fact.text);
      }
    } else if (watch.uuids.includes(fact.uuid)) {
      found[fact.kind].add(fact.uuid);
    }
  }
  return {
    mark: { path: MEMORY_PATH, offset: state.facts.length },
    ...found,
    queued,
    queuedUnnamed,
    dequeued,
  };
}

function interrupt(state: SessionState): PipeWrite {
  const refusal = wrote(state);
  if (refusal !== undefined) {
    return refusal;
  }
  state.lines.push({ kind: "interrupt" });
  endTurn(state);
  return answerOf(state);
}

/** What the inbox sees of the session: its port. */
function portOf(state: SessionState): PipeSession {
  return {
    send: (_seat: SeatName, message: PipeMessageLine): Promise<PipeWrite> =>
      Promise.resolve(send(state, message)),
    cancel: async (_seat: SeatName, uuid: string): Promise<PipeWrite> => {
      const written = cancel(state, uuid);
      const held = state.cancelAnswerHeld;
      state.cancelAnswerHeld = undefined;
      await held;
      return written;
    },
    target: (): PipeTarget | undefined => state.target,
    isTargetPending: (): boolean => state.isTargetPending,
    isReady: (): boolean => state.hasLauncherAsked,
    interrupt: (): Promise<PipeWrite> => Promise.resolve(interrupt(state)),
    running: (): readonly string[] => [...state.tools],
    detach: (_seat: SeatName, toolUse: string): Promise<PipeWrite> => Promise.resolve(detach(state, toolUse)),
    mark: (): PipeMark => ({ path: MEMORY_PATH, offset: state.facts.length }),
    read: (_seat: SeatName, watch: PipeWatch): PipeRead => read(state, watch),
  };
}

/** How the program's profile and launcher are set up, for a test. */
function setupOf(
  state: SessionState,
): Pick<
  PipeSessionMemory,
  | "setLauncher"
  | "setHasLines"
  | "setTarget"
  | "setTargetPending"
  | "setLauncherAsked"
  | "setShowsDequeue"
  | "setShowsQueuedWords"
  | "setShowsCancelRemoval"
  | "holdNextCancelAnswer"
> {
  return {
    setLauncher: (mode: LauncherMode): void => {
      state.mode = mode;
    },
    setHasLines: (hasLines: boolean): void => {
      state.hasLines = hasLines;
    },
    setTarget: (target: PipeTarget | undefined): void => {
      state.target = target;
    },
    setTargetPending: (isPending: boolean): void => {
      state.isTargetPending = isPending;
    },
    setLauncherAsked: (hasAsked: boolean): void => {
      state.hasLauncherAsked = hasAsked;
    },
    setShowsDequeue: (isShown: boolean): void => {
      state.isDequeueShown = isShown;
    },
    setShowsQueuedWords: (isShown: boolean): void => {
      state.isQueuedWordsShown = isShown;
    },
    setShowsCancelRemoval: (isShown: boolean): void => {
      state.isCancelRemovalShown = isShown;
    },
    holdNextCancelAnswer: (): (() => void) => {
      const gate = Promise.withResolvers<void>();
      state.cancelAnswerHeld = gate.promise;
      return gate.resolve;
    },
  };
}

function createPipeSessionMemory(): PipeSessionMemory {
  const state: SessionState = {
    isWorking: false,
    isStartDelayed: false,
    delayedStart: undefined,
    mode: "written",
    hasLines: true,
    isDequeueShown: true,
    isQueuedWordsShown: false,
    isCancelRemovalShown: false,
    cancelAnswerHeld: undefined,
    target: undefined,
    isTargetPending: false,
    hasLauncherAsked: true,
    tools: [],
    queue: [],
    facts: [],
    lines: [],
    ran: [],
  };
  return {
    ...portOf(state),
    ...setupOf(state),
    startTurn: (): void => {
      state.isWorking = true;
    },
    toolStep: (): void => {
      for (const queued of state.queue.splice(0)) {
        state.facts.push({ kind: "absorbed", uuid: queued.uuid });
        state.ran.push(queued.text);
      }
    },
    endTurn: (): void => endTurn(state),
    clearQueue: (): void => {
      for (const queued of state.queue.splice(0)) {
        state.facts.push({ kind: "dropped", uuid: queued.uuid });
      }
    },
    deskQueues: (): void => {
      state.facts.push({ kind: "queued", text: undefined });
    },
    delayNextStart: (): void => {
      state.isStartDelayed = true;
    },
    startDelayed: (): void => {
      const { delayedStart } = state;
      state.delayedStart = undefined;
      if (delayedStart !== undefined) {
        startOn(state, delayedStart);
      }
    },
    runTool: (toolUse: string): void => {
      state.tools.push(toolUse);
    },
    endTool: (toolUse: string): void => endTool(state, toolUse),
    written: (): readonly WrittenLine[] => state.lines,
    ran: (): readonly string[] => state.ran,
    waiting: (): readonly string[] => state.queue.map((queued) => queued.text),
    isWorking: (): boolean => state.isWorking,
  };
}

export type { PipeSessionMemory };
export { createPipeSessionMemory, MEMORY_SETTLE_MS };
