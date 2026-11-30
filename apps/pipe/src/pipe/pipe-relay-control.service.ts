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
 * Control-line dispatch and post-swap replay for `pipe-relay.service.ts`: decides control frames,
 * replays `initialize` and stateful post-init control lines onto a replacement sink, and routes
 * both swap and post-swap write failures through `onFailed` so `seatd-pipe` never deadlocks.
 */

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
}

async function sendEach(host: RelayControlHost, lines: readonly Uint8Array[], index: number): Promise<void> {
  const current = lines[index];
  if (current === undefined) {
    return;
  }
  await host.send(current);
  await sendEach(host, lines, index + 1);
}

function decideControlLine(host: RelayControlHost, options: RelayOptions, text: string): ControlDecision {
  try {
    return options.onControlLine(text);
  } catch (error: unknown) {
    host.onError?.(`seatd-pipe: control line handler failed: ${describeError(error)}`);
    return "pass";
  }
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
  decision: { swap(): Promise<SwapResult>; onFailed?(): void },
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
    if (!isRolledBack) {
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
  recordReplayableLine(host, options, text, line);
  if (!host.isFirstLineDone) {
    await host.sendCaller(line);
    return;
  }
  const decision = decideControlLine(host, options, text);
  if (decision === "pass") {
    await host.sendCaller(line);
    return;
  }
  if (decision === "consume") {
    host.isAtBoundary = true;
    await host.putWaiting();
    return;
  }
  await runSwapDecision(host, options, decision, line);
}

/** Handles one completed buffered control, sniffed JSON, or oversized-flush segment from the relay. */
async function applyBufferedStep(host: RelayControlHost, step: BufferedStep): Promise<void> {
  if (step.kind === "control") {
    await completeControlLine(host, step.line);
  } else if (step.kind === "flush") {
    await host.sendCaller(step.bytes);
  } else if (step.kind === "sniffed") {
    const text = lineTextOf(step.line);
    if (isControlFrameLine(text)) {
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
