import { collectReplayLines } from "./pipe-control-replay.policy.ts";
import type { ControlDecision, RelayOptions, RelaySink, SwapResult } from "./pipe-relay.types.ts";
import type { RelayControlHost } from "./pipe-relay-control.types.ts";

/*
 * A swap of the program behind the relay, on a line that decided one: the replacement is given `initialize` and the
 * stateful control lines kept for it, then what the program before it never answered, then the line itself. A swap or
 * a write after it that fails is told through `onFailed`, so `seatd-pipe` never deadlocks.
 */

const encoder = new TextEncoder();

type SwapDecision = Exclude<
  ControlDecision,
  "pass" | "consume" | { readonly later: Promise<unknown> } | { answersHeld(held: string): boolean }
>;

async function sendEach(host: RelayControlHost, lines: readonly Uint8Array[], index: number): Promise<void> {
  const current = lines[index];
  if (current === undefined || host.isClosed()) {
    return;
  }
  await host.send(current);
  await sendEach(host, lines, index + 1);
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

/**
 * Runs what must be done before the program is replaced. Whether the swap goes on: not once the relay closed
 * meanwhile, when what failed matters to no one.
 */
async function isPrepared(
  host: RelayControlHost,
  decision: SwapDecision,
  line: Uint8Array,
): Promise<boolean> {
  if (decision.prepare === undefined) {
    return true;
  }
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
  return !host.isClosed();
}

async function runSwapDecision(
  host: RelayControlHost,
  options: RelayOptions,
  input: {
    readonly decision: SwapDecision;
    readonly held: { readonly text: string; readonly isUser: boolean };
    readonly line: Uint8Array;
  },
): Promise<void> {
  const { decision, held, line } = input;
  try {
    if (!(await isPrepared(host, decision, line))) {
      return;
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
    host.state.sink = sink;
    await replayable;
    await sendEach(host, collectReplayLines(host.state, options), 0);
    const again = (await askedAgain) ?? [];
    await sendEach(
      host,
      again.map((asked) => encoder.encode(`${asked}\n`)),
      0,
    );
    if (!host.isClosed() && decision.shouldSendLine !== false) {
      if (held.isUser) {
        await host.sendCaller(line, options.onUserLine?.(held.text));
      } else if (isRolledBack !== true) {
        await sendSwapLine(host, decision, line);
      }
    }
  } catch (error) {
    host.close();
    decision.onFailed?.();
    throw error;
  }
  host.state.isAtBoundary = true;
  host.state.hasFirstLine = true;
  host.noteFirstLine();
  await host.putWaiting();
}

export { runSwapDecision };
