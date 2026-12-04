import {
  collectReplayLines,
  isControlFrameLine,
  isUserFrameLine,
  type ReplayStore,
  recordReplayableLine,
} from "./pipe-control-replay.policy.ts";
import type { ControlDecision, RelayOptions, RelaySink, SwapResult } from "./pipe-relay.types.ts";
import { type BufferedStep, describeError, lineTextOf } from "./pipe-relay-framing.policy.ts";

/*
 * Held-line dispatch and post-swap replay for `pipe-relay.service.ts`: decides control frames, and user messages when
 * the options decide them, replays `initialize` and stateful post-init control lines onto a replacement sink, and
 * routes both swap and post-swap write failures through `onFailed` so `seatd-pipe` never deadlocks. A line told to
 * wait is put back in line once its wait ends, and the lines after it go on meanwhile.
 */

type SwapDecision = Exclude<ControlDecision, "pass" | "consume" | { readonly later: Promise<unknown> }>;

interface RelayControlHost extends ReplayStore {
  sink: RelaySink;
  isFirstLineDone: boolean;
  isAtBoundary: boolean;
  hasFirstLine: boolean;
  readonly options: RelayOptions | undefined;
  readonly onError: ((line: string) => void) | undefined;
  close(): void;
  send(bytes: Uint8Array): Promise<void>;
  sendCaller(bytes: Uint8Array): Promise<void>;
  putWaiting(): Promise<void>;
  /** Puts a held line back in line, to be decided again when its turn comes. */
  requeue(line: Uint8Array): void;
}

async function sendEach(host: RelayControlHost, lines: readonly Uint8Array[], index: number): Promise<void> {
  const current = lines[index];
  if (current === undefined) {
    return;
  }
  await host.send(current);
  await sendEach(host, lines, index + 1);
}

function decideHeldLine(
  host: RelayControlHost,
  options: RelayOptions,
  held: { readonly text: string; readonly isUser: boolean },
): ControlDecision {
  try {
    if (held.isUser && options.decideUserLine !== undefined) {
      return options.decideUserLine(held.text);
    }
    return options.onControlLine(held.text);
  } catch (error: unknown) {
    host.onError?.(`seatd-pipe: control line handler failed: ${describeError(error)}`);
    return "pass";
  }
}

/** Sends a held line on to the program, telling of it first when it is a user message. */
async function passHeldLine(host: RelayControlHost, line: Uint8Array, isUser: boolean): Promise<void> {
  if (isUser) {
    host.options?.onUserLine?.();
  }
  await host.sendCaller(line);
}

function unwrapSwap(swapped: Exclude<SwapResult, undefined>): {
  readonly sink: RelaySink;
  readonly isRolledBack: boolean;
} {
  if ("sink" in swapped) {
    return { sink: swapped.sink, isRolledBack: swapped.isRolledBack === true };
  }
  return { sink: swapped, isRolledBack: false };
}

async function runSwapDecision(
  host: RelayControlHost,
  options: RelayOptions,
  decision: SwapDecision,
  line: Uint8Array,
): Promise<void> {
  try {
    const swapped = await decision.swap();
    if (swapped === undefined) {
      await host.sendCaller(line);
      return;
    }
    const { sink, isRolledBack } = unwrapSwap(swapped);
    host.sink = sink;
    await sendEach(host, collectReplayLines(host, options), 0);
    if (!isRolledBack && decision.shouldSendLine !== false) {
      await host.send(line);
    }
  } catch (error) {
    host.close();
    decision.onFailed?.();
    throw error;
  }
  host.isAtBoundary = true;
  host.hasFirstLine = true;
  await host.putWaiting();
}

async function completeControlLine(host: RelayControlHost, line: Uint8Array): Promise<void> {
  if (host.options === undefined) {
    await host.sendCaller(line);
    return;
  }
  const { options } = host;
  const text = lineTextOf(line);
  const isUser = options.decideUserLine !== undefined && isUserFrameLine(text);
  recordReplayableLine(host, options, text, line);
  if (!host.isFirstLineDone) {
    await passHeldLine(host, line, isUser);
    return;
  }
  const decision = decideHeldLine(host, options, { text, isUser });
  if (decision === "pass") {
    await passHeldLine(host, line, isUser);
    return;
  }
  if (decision === "consume" || "later" in decision) {
    if (decision !== "consume") {
      decision.later.then(
        (): void => host.requeue(line),
        (error: unknown): void => {
          host.onError?.(`seatd-pipe: a held line's wait failed, so it goes on now: ${describeError(error)}`);
          host.requeue(line);
        },
      );
    }
    host.isAtBoundary = true;
    await host.putWaiting();
    return;
  }
  await runSwapDecision(host, options, decision, line);
}

function opensAsUserLine(options: RelayOptions | undefined, bytes: Uint8Array): boolean {
  if (options?.decideUserLine === undefined || options.userPrefix === undefined) {
    return false;
  }
  const opening = new TextDecoder().decode(bytes.subarray(0, options.userPrefix.length));
  return opening === options.userPrefix;
}

/** Handles one completed buffered control, sniffed JSON, or oversized-flush segment from the relay. */
async function applyBufferedStep(host: RelayControlHost, step: BufferedStep): Promise<void> {
  if (step.kind === "control") {
    await completeControlLine(host, step.line);
  } else if (step.kind === "flush") {
    // A held line too long to be decided goes on as it is; a user message is told of as it goes.
    if (opensAsUserLine(host.options, step.bytes)) {
      host.options?.onUserLine?.();
    }
    await host.sendCaller(step.bytes);
  } else if (step.kind === "sniffed") {
    const text = lineTextOf(step.line);
    if (isControlFrameLine(text) || (host.options?.decideUserLine !== undefined && isUserFrameLine(text))) {
      await completeControlLine(host, step.line);
      return;
    }
    if (host.options?.onUserLine !== undefined && isUserFrameLine(text)) {
      host.options.onUserLine();
    }
    await host.sendCaller(step.line);
  }
}

interface RelayControlState extends ReplayStore {
  sink: RelaySink;
  isFirstLineDone: boolean;
  isAtBoundary: boolean;
  hasFirstLine: boolean;
  readonly options: RelayOptions | undefined;
  readonly onError: ((line: string) => void) | undefined;
}

interface RelayControlActions {
  close(): void;
  send(bytes: Uint8Array): Promise<void>;
  sendCaller(bytes: Uint8Array): Promise<void>;
  putWaiting(): Promise<void>;
  requeue(line: Uint8Array): void;
}

function controlHostOf(state: RelayControlState, actions: RelayControlActions): RelayControlHost {
  return {
    get sink(): RelaySink {
      return state.sink;
    },
    set sink(next: RelaySink) {
      state.sink = next;
    },
    get firstLine(): Uint8Array[] | undefined {
      return state.firstLine;
    },
    get initLine(): Uint8Array | undefined {
      return state.initLine;
    },
    set initLine(next: Uint8Array | undefined) {
      state.initLine = next;
    },
    get postInitLines(): Map<string, Uint8Array> {
      return state.postInitLines;
    },
    get isFirstLineDone(): boolean {
      return state.isFirstLineDone;
    },
    get isAtBoundary(): boolean {
      return state.isAtBoundary;
    },
    set isAtBoundary(isAtBoundary: boolean) {
      state.isAtBoundary = isAtBoundary;
    },
    get hasFirstLine(): boolean {
      return state.hasFirstLine;
    },
    set hasFirstLine(hasFirstLine: boolean) {
      state.hasFirstLine = hasFirstLine;
    },
    options: state.options,
    onError: state.onError,
    ...actions,
  };
}

export type { RelayControlHost };
export { applyBufferedStep, completeControlLine, controlHostOf };
