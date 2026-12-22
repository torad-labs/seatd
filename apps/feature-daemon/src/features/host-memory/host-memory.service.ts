import type { HostFacts } from "@seatd/host/host-facts.port";
import type { MemoryLevel } from "@seatd/protocol/verb-memory-wait";
import type { Clock, TimerId } from "#kernel/clock.port.ts";

/*
 * Callers held until the host's available memory is on the asked side of a level (`waitMemory`,
 * docs/architecture.md "Waiting for memory"). The kernel announces no crossing of a level to anyone, so while any
 * caller is held the figure is read once a period, one read however many callers wait, and with none held nothing is
 * read and no timer runs. The service only reports: nothing in the daemon stops, slows or refuses by this figure.
 */

/** How often the figure is read while a caller waits: soon enough to act on, and one short read of a kernel file. */
const SAMPLE_MS = 1000;

const DROPPED: MemoryWaitOutcome = { kind: "dropped" };
const QUIESCED: MemoryWaitOutcome = { kind: "quiesced" };

/** One caller held for a level. Answering it lets go of all it holds, and a second answer does nothing. */
interface Waiter {
  readonly level: MemoryLevel;
  answer(outcome: MemoryWaitOutcome): void;
}

interface HostMemoryState extends HostMemoryDeps {
  readonly waiters: Set<Waiter>;
  /** The next read, armed only while a caller is held. */
  sample: TimerId | undefined;
  /** The machine's whole memory, once it has been read. */
  totalBytes: number | undefined;
  isClosed: boolean;
}

function isOnSide(level: MemoryLevel, availableBytes: number): boolean {
  if (level.side === "below") {
    return availableBytes < level.bytes;
  }
  return availableBytes >= level.bytes;
}

/**
 * One try at the figure. `failed` is a read that did not work this time, as when no file descriptor is to spare: it
 * says nothing of the host, so a held caller waits for the next one, and nothing is thrown into the timer that read.
 */
type Figure =
  | { readonly kind: "read"; readonly availableBytes: number; readonly totalBytes: number | undefined }
  | { readonly kind: "unreadable" }
  | { readonly kind: "failed"; readonly reason: string };

/** Reads what is available now, and the machine's whole memory the first time it is asked: that stays the same. */
function readFigure(state: HostMemoryState): Figure {
  try {
    const availableBytes = state.memory.availableMemoryBytes();
    if (availableBytes === undefined) {
      return { kind: "unreadable" };
    }
    state.totalBytes ??= state.memory.memoryBytes();
    return { kind: "read", availableBytes, totalBytes: state.totalBytes };
  } catch (error) {
    return { kind: "failed", reason: String(error) };
  }
}

/** What the caller is told of its level by this figure: met or not, or why there is none to judge. */
function judge(
  figure: Figure,
  asked: { readonly level: MemoryLevel; readonly hasWaited: boolean },
): MemoryWaitOutcome {
  if (figure.kind !== "read") {
    return figure;
  }
  return { ...figure, isMet: isOnSide(asked.level, figure.availableBytes), hasWaited: asked.hasWaited };
}

/** Whether the outcome ends the wait: the level is met, or the host has no figure that could ever meet it. */
function isSettled(outcome: MemoryWaitOutcome): boolean {
  if (outcome.kind === "read") {
    return outcome.isMet;
  }
  return outcome.kind !== "failed";
}

/** Reads the figure once and answers every caller it settles. */
function sampleOnce(state: HostMemoryState): void {
  const figure = readFigure(state);
  for (const waiter of [...state.waiters]) {
    const outcome = judge(figure, { level: waiter.level, hasWaited: true });
    if (isSettled(outcome)) {
      waiter.answer(outcome);
    }
  }
}

function armSample(state: HostMemoryState): void {
  if (state.sample !== undefined || state.waiters.size === 0) {
    return;
  }
  state.sample = state.clock.setTimer(SAMPLE_MS, (): void => {
    state.sample = undefined;
    sampleOnce(state);
    armSample(state);
  });
}

function stopSampleWhenIdle(state: HostMemoryState): void {
  if (state.sample === undefined || state.waiters.size > 0) {
    return;
  }
  state.clock.clearTimer(state.sample);
  state.sample = undefined;
}

/** Holds the caller until a read settles it, its deadline comes, or its connection closes, whichever is first. */
function hold(state: HostMemoryState, request: MemoryWaitRequest): Promise<MemoryWaitOutcome> {
  const { level, timeoutMs, connectionLost } = request;
  const answered = Promise.withResolvers<MemoryWaitOutcome>();
  const onLost = (): void => {
    waiter.answer(DROPPED);
  };
  const waiter: Waiter = {
    level,
    answer: (outcome: MemoryWaitOutcome): void => {
      if (!state.waiters.delete(waiter)) {
        return;
      }
      state.clock.clearTimer(deadline);
      connectionLost.removeEventListener("abort", onLost);
      stopSampleWhenIdle(state);
      answered.resolve(outcome);
    },
  };
  const deadline = state.clock.setTimer(timeoutMs, (): void => {
    waiter.answer(judge(readFigure(state), { level, hasWaited: true }));
  });
  state.waiters.add(waiter);
  connectionLost.addEventListener("abort", onLost, { once: true });
  armSample(state);
  return answered.promise;
}

function waitFor(state: HostMemoryState, request: MemoryWaitRequest): Promise<MemoryWaitOutcome> {
  if (request.connectionLost.aborted) {
    return Promise.resolve(DROPPED);
  }
  if (state.isClosed) {
    return Promise.resolve(QUIESCED);
  }
  const now = judge(readFigure(state), { level: request.level, hasWaited: false });
  if (isSettled(now) || request.timeoutMs === 0) {
    return Promise.resolve(now);
  }
  return hold(state, request);
}

export interface HostMemoryDeps {
  /** The machine's memory, all of it and what is available. */
  readonly memory: Pick<HostFacts, "memoryBytes" | "availableMemoryBytes">;
  readonly clock: Clock;
}

export interface MemoryWaitRequest {
  readonly level: MemoryLevel;
  /** How long the caller is held at most; 0 only looks. */
  readonly timeoutMs: number;
  /** Aborts when the caller's connection closes, which lets the caller go. */
  readonly connectionLost: AbortSignal;
}

/**
 * `read`: the figure as the caller was answered, and whether it met the level (not, when the deadline came first or
 * a deadline of 0 only looked). `unreadable`: the host gives no such figure. `failed`: it could not be read as the
 * deadline came, which another try may do. `dropped`: the caller's connection closed, and no one hears it. `quiesced`: the daemon quiesced for its restart, so the caller asks the next one.
 */
export type MemoryWaitOutcome =
  | {
      readonly kind: "read";
      readonly isMet: boolean;
      readonly availableBytes: number;
      readonly totalBytes: number | undefined;
      readonly hasWaited: boolean;
    }
  | Exclude<Figure, { readonly kind: "read" }>
  | { readonly kind: "dropped" }
  | { readonly kind: "quiesced" };

export interface HostMemoryService {
  /** Answers at once when the level is met now, and otherwise at the first read that meets it or at the deadline. */
  wait(request: MemoryWaitRequest): Promise<MemoryWaitOutcome>;
  /** Answers every held caller `quiesced`, now and from now on, so none holds the quiesce. */
  endWaits(): void;
}

export function createHostMemoryService(deps: HostMemoryDeps): HostMemoryService {
  const state: HostMemoryState = {
    memory: deps.memory,
    clock: deps.clock,
    waiters: new Set(),
    sample: undefined,
    totalBytes: undefined,
    isClosed: false,
  };
  return {
    wait: (request: MemoryWaitRequest): Promise<MemoryWaitOutcome> => waitFor(state, request),
    endWaits: (): void => {
      state.isClosed = true;
      for (const waiter of [...state.waiters]) {
        waiter.answer(QUIESCED);
      }
    },
  };
}
