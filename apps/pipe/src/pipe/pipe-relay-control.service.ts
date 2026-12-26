import {
  collectReplayLines,
  isControlFrameLine,
  isUserFrameLine,
  type ReplayStore,
  recordReplayableLine,
} from "./pipe-control-replay.policy.ts";
import type { ControlDecision, RelayOptions, RelaySink, SwapResult } from "./pipe-relay.types.ts";
import { type BufferedStep, describeError, lineTextOf, opensUserFrame } from "./pipe-relay-framing.policy.ts";

/*
 * Held-line dispatch and post-swap replay for `pipe-relay.service.ts`: decides control frames, and user messages when
 * the options decide them, replays `initialize` and stateful post-init control lines onto a replacement sink, asks it
 * what the program before it never answered, and routes both swap and post-swap write failures through `onFailed` so
 * `seatd-pipe` never deadlocks. A line told to wait is put back in line once its wait ends, and the lines after it go
 * on meanwhile; a line after it may answer it first, and it is then never written.
 */

const decoder = new TextDecoder();
const encoder = new TextEncoder();

type SwapDecision = Exclude<
  ControlDecision,
  "pass" | "consume" | { readonly later: Promise<unknown> } | { answersHeld(held: string): boolean }
>;

interface RelayControlHost extends ReplayStore, RelayControlActions {
  sink: RelaySink;
  isFirstLineDone: boolean;
  isAtBoundary: boolean;
  hasFirstLine: boolean;
  readonly options: RelayOptions | undefined;
  readonly onError: ((line: string) => void) | undefined;
}

async function sendEach(host: RelayControlHost, lines: readonly Uint8Array[], index: number): Promise<void> {
  const current = lines[index];
  if (current === undefined || host.isClosed()) {
    return;
  }
  await host.send(current);
  await sendEach(host, lines, index + 1);
}

function decideHeldLine(
  host: RelayControlHost,
  options: RelayOptions,
  held: { readonly text: string; readonly isUser: boolean },
): ControlDecision | Promise<() => ControlDecision> {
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

/** Sends a held line on to the program, telling of it first, by its text, when it is a user message. */
async function passHeldLine(
  host: RelayControlHost,
  line: Uint8Array,
  held: { readonly text: string; readonly isUser: boolean },
): Promise<void> {
  if (held.isUser) {
    await host.sendCaller(line, host.options?.onUserLine?.(held.text));
    return;
  }
  if (host.options !== undefined) {
    recordReplayableLine(host, host.options, held.text, line);
  }
  await host.sendCaller(line);
}

function unwrapSwap(swapped: Exclude<SwapResult, undefined>): Extract<SwapResult, { sink: RelaySink }> {
  if ("sink" in swapped) {
    return swapped;
  }
  return { sink: swapped };
}

/** Sends a swap's line on to the replacement, held to be decided again once its answer comes, when one is awaited. */
async function sendSwapLine(host: RelayControlHost, decision: SwapDecision, line: Uint8Array): Promise<void> {
  await host.send(line);
  const answered = decision.untilAnswered?.();
  if (answered !== undefined) {
    host.holdUntil(line, answered);
  }
}

async function runSwapDecision(
  host: RelayControlHost,
  options: RelayOptions,
  decision: SwapDecision,
  line: Uint8Array,
): Promise<void> {
  try {
    if (decision.prepare !== undefined) {
      host.preparing(line);
      try {
        await decision.prepare();
      } catch (error) {
        if (!host.isClosed()) {
          throw error;
        }
      } finally {
        host.preparing(undefined);
      }
      if (host.isClosed()) {
        return;
      }
    }
    const swapped = await decision.swap();
    if (host.isClosed()) {
      return;
    }
    if (swapped === undefined) {
      await host.sendCaller(line);
      return;
    }
    const { sink, isRolledBack, replayable, askedAgain } = unwrapSwap(swapped);
    host.sink = sink;
    await replayable;
    await sendEach(host, collectReplayLines(host, options), 0);
    const again = (await askedAgain) ?? [];
    await sendEach(
      host,
      again.map((asked) => encoder.encode(`${asked}\n`)),
      0,
    );
    if (!(host.isClosed() || isRolledBack === true) && decision.shouldSendLine !== false) {
      await sendSwapLine(host, decision, line);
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

async function preparedDecision(
  host: RelayControlHost,
  line: Uint8Array,
  deciding: Promise<() => ControlDecision>,
): Promise<ControlDecision> {
  host.preparing(line);
  try {
    const decide = await deciding;
    if (host.isClosed()) {
      return "consume";
    }
    return decide();
  } finally {
    host.preparing(undefined);
  }
}

/** Decides a held line, `text` its decoded form when the caller has it, decoded here otherwise and only once. */
async function completeControlLine(host: RelayControlHost, line: Uint8Array, text?: string): Promise<void> {
  if (host.options === undefined) {
    await host.sendCaller(line);
    return;
  }
  const { options } = host;
  const lineText = text ?? lineTextOf(line);
  const held = { text: lineText, isUser: options.decideUserLine !== undefined && isUserFrameLine(lineText) };
  if (!host.isFirstLineDone) {
    await passHeldLine(host, line, held);
    return;
  }
  let decision = decideHeldLine(host, options, held);
  if (decision instanceof Promise) {
    decision = await preparedDecision(host, line, decision);
  }
  await applyDecision(host, { options, held, line }, decision);
}

async function applyDecision(
  host: RelayControlHost,
  input: {
    readonly options: RelayOptions;
    readonly held: { readonly text: string; readonly isUser: boolean };
    readonly line: Uint8Array;
  },
  decision: ControlDecision,
): Promise<void> {
  const { options, line, held } = input;
  if (decision === "pass") {
    await passHeldLine(host, line, held);
    return;
  }
  if (decision !== "consume" && "answersHeld" in decision) {
    host.withdrawHeld((heldText: string): boolean => decision.answersHeld(heldText));
    await passHeldLine(host, line, held);
    return;
  }
  if (decision === "consume" || "later" in decision) {
    if (decision !== "consume") {
      host.holdUntil(line, decision.later);
      if (decision.inquiry !== undefined) {
        await host.send(decision.inquiry);
      }
    }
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
    // A line too long to be a control line goes on undecided, a user message's as it comes; the relay lets go of one
    // only when nothing must wait for it to be decided.
    if (host.options?.onUserLine !== undefined && opensUserFrame(step.bytes)) {
      await host.sendCaller(step.bytes, host.options.onUserLine(decoder.decode(step.bytes)));
      return;
    }
    await host.sendCaller(step.bytes);
  } else if (step.kind === "sniffed") {
    const text = lineTextOf(step.line);
    if (isControlFrameLine(text) || (host.options?.decideUserLine !== undefined && isUserFrameLine(text))) {
      await completeControlLine(host, step.line, text);
      return;
    }
    if (host.options?.onUserLine !== undefined && isUserFrameLine(text)) {
      await host.sendCaller(step.line, host.options.onUserLine(text));
      return;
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
  preparing(line: Uint8Array | undefined): void;
  isClosed(): boolean;
  send(bytes: Uint8Array): Promise<void>;
  sendCaller(bytes: Uint8Array, marker?: Uint8Array): Promise<void>;
  putWaiting(): Promise<void>;
  holdUntil(line: Uint8Array, wait: Promise<unknown>): void;
  /** Takes out of the hold each held line `answers` says it answered, in the order they came. */
  withdrawHeld(answers: (line: string) => boolean): void;
  /** Wakes waiters once the caller's first whole line has reached the program. */
  noteFirstLine(): void;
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
    get postInitLines(): ReplayStore["postInitLines"] {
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
      if (hasFirstLine) {
        actions.noteFirstLine();
      }
    },
    options: state.options,
    onError: state.onError,
    ...actions,
  };
}

export type { RelayControlHost };
export { applyBufferedStep, completeControlLine, controlHostOf };
