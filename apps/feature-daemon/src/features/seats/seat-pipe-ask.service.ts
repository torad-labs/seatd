import type { Clock, TimerId } from "#kernel/clock.port.ts";
import type { PipeTarget } from "#kernel/pipe-target.ts";
import { ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { PipeAsk, PipeTakeResult } from "./seat-pipe-input.types.ts";

/* Holds one waiting long-poll and the last-ask liveness record per pipe seat. */

const EMPTY_INPUT: PipeTakeResult = { next: undefined };

interface Asking {
  readonly timer: TimerId;
  readonly token: string;
  answer(reply: PipeTakeResult): void;
}

interface Asked {
  readonly at: number;
  readonly token: string;
  readonly target: PipeTarget | undefined;
}

interface AskWaiters {
  has(seat: SeatName): boolean;
  tokenOf(seat: SeatName): string | undefined;
  recordAsk(seat: SeatName, ask: PipeAsk): void;
  targetOf(seat: SeatName, token: string | undefined): PipeTarget | undefined;
  hasAsked(seat: SeatName, token: string): boolean;
  isReady(seat: SeatName, options: { readonly token: string; readonly goneAfterMs: number }): boolean;
  livenessRefusal(
    seat: SeatName,
    options: { readonly token: string; readonly goneAfterMs: number },
  ): string | undefined;
  wake(seat: SeatName, reply: PipeTakeResult): boolean;
  wait(
    seat: SeatName,
    options: { readonly token: string; readonly holdMs: number; readonly lost: AbortSignal | undefined },
  ): Promise<Result<PipeTakeResult, string>>;
}

function targetFromAsk(ask: PipeAsk): PipeTarget | undefined {
  if (ask.childId === undefined && ask.cancelScope === undefined) {
    return undefined;
  }
  return { childId: ask.childId, cancelScope: ask.cancelScope };
}

interface WaitContext {
  readonly clock: Pick<Clock, "monotonicMs" | "setTimer" | "clearTimer">;
  readonly asking: Map<SeatName, Asking>;
  readonly askedAt: Map<SeatName, Asked>;
  wake(seat: SeatName, reply: PipeTakeResult): boolean;
}

function waitForAsk(
  ctx: WaitContext,
  seat: SeatName,
  options: { readonly token: string; readonly holdMs: number; readonly lost: AbortSignal | undefined },
): Promise<Result<PipeTakeResult, string>> {
  ctx.wake(seat, EMPTY_INPUT);
  return new Promise((resolve) => {
    let timer: TimerId | undefined;
    const answer = (reply: PipeTakeResult): void => {
      options.lost?.removeEventListener("abort", onLost);
      resolve(ok(reply));
    };
    const onLost = (): void => {
      if (timer !== undefined && ctx.asking.get(seat)?.timer === timer) {
        ctx.asking.delete(seat);
        ctx.clock.clearTimer(timer);
        answer(EMPTY_INPUT);
      }
    };
    timer = ctx.clock.setTimer(options.holdMs, () => {
      if (ctx.asking.get(seat)?.timer === timer) {
        ctx.asking.delete(seat);
        const asked = ctx.askedAt.get(seat);
        if (asked !== undefined) {
          ctx.askedAt.set(seat, { ...asked, at: ctx.clock.monotonicMs() });
        }
        answer(EMPTY_INPUT);
      }
    });
    options.lost?.addEventListener("abort", onLost, { once: true });
    ctx.asking.set(seat, { timer, token: options.token, answer });
  });
}

function createAskWaiters(clock: Pick<Clock, "monotonicMs" | "setTimer" | "clearTimer">): AskWaiters {
  const asking = new Map<SeatName, Asking>();
  const askedAt = new Map<SeatName, Asked>();
  const wake = (seat: SeatName, reply: PipeTakeResult): boolean => {
    const entry = asking.get(seat);
    if (entry === undefined) {
      return false;
    }
    asking.delete(seat);
    clock.clearTimer(entry.timer);
    entry.answer(reply);
    return true;
  };
  const ctx: WaitContext = { clock, asking, askedAt, wake };
  return {
    has: (seat: SeatName): boolean => asking.has(seat),
    tokenOf: (seat: SeatName): string | undefined => asking.get(seat)?.token,
    recordAsk: (seat: SeatName, ask: PipeAsk): void => {
      askedAt.set(seat, { at: clock.monotonicMs(), token: ask.token, target: targetFromAsk(ask) });
    },
    targetOf: (seat: SeatName, token: string | undefined): PipeTarget | undefined => {
      const asked = askedAt.get(seat);
      if (token !== undefined && asked?.token === token) {
        return asked.target;
      }
      return undefined;
    },
    hasAsked: (seat: SeatName, token: string): boolean => askedAt.get(seat)?.token === token,
    isReady: (seat: SeatName, options: { readonly token: string; readonly goneAfterMs: number }): boolean => {
      const asked = askedAt.get(seat);
      if (asked?.token !== options.token) {
        return false;
      }
      return asking.has(seat) || clock.monotonicMs() - asked.at <= options.goneAfterMs;
    },
    livenessRefusal: (
      seat: SeatName,
      options: { readonly token: string; readonly goneAfterMs: number },
    ): string | undefined => {
      const asked = askedAt.get(seat);
      if (asked?.token !== options.token) {
        return "the seat's launcher has never asked for input, so it carries none";
      }
      if (!asking.has(seat) && clock.monotonicMs() - asked.at > options.goneAfterMs) {
        return `the seat's launcher has not asked for input in ${options.goneAfterMs} ms, so it carries none`;
      }
      return undefined;
    },
    wake,
    wait: (
      seat: SeatName,
      options: { readonly token: string; readonly holdMs: number; readonly lost: AbortSignal | undefined },
    ): Promise<Result<PipeTakeResult, string>> => waitForAsk(ctx, seat, options),
  };
}

export type { AskWaiters };
export { createAskWaiters, EMPTY_INPUT };
