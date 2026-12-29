import type { Clock, TimerId } from "#kernel/clock.port.ts";
import type { PipeTarget } from "#kernel/pipe-target.ts";
import { ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type {
  BeginningOptions,
  EndedOptions,
  PipeAsk,
  PipeTakeResult,
  PipeTargetLookup,
  PipeTargetSnapshot,
} from "./seat-pipe-input.types.ts";
import { createTargetBook } from "./seat-pipe-targets.service.ts";

/*
 * Holds one waiting long-poll and the last-ask liveness record per pipe seat, and when each seat's last ask was
 * answered on a connection still open: a launcher asks again at once after each answer, so one answered moments ago
 * is still there, unless its connection was lost.
 */

const EMPTY_INPUT: PipeTakeResult = { next: undefined };

interface Asking {
  readonly timer: TimerId;
  readonly token: string;
  answer(reply: PipeTakeResult): void;
}

interface Asked {
  readonly at: number;
  readonly token: string;
}

/** Who presence is asked of: the token the seat's process runs under, if any, and how long an answered ask counts. */
interface PresenceAsk {
  readonly token: string | undefined;
  readonly slackMs: number;
}

interface AskWaiters {
  has(seat: SeatName): boolean;
  /** Whether the launcher holds an ask under `token` now, or had one answered within `slackMs`, connection open. */
  isPresent(seat: SeatName, options: PresenceAsk): boolean;
  tokenOf(seat: SeatName): string | undefined;
  recordAsk(seat: SeatName, ask: PipeAsk): "fresh" | "stale";
  targetOf(seat: SeatName, token: string | undefined): PipeTarget | undefined;
  snapshot(seat: SeatName, token: string | undefined): PipeTargetSnapshot;
  lookup(
    seat: SeatName,
    token: string | undefined,
    options: { readonly generation: number },
  ): PipeTargetLookup;
  isTargetPending(seat: SeatName, token: string | undefined): boolean;
  pendingSince(seat: SeatName, token: string | undefined): number | undefined;
  adoptedReplacing(seat: SeatName, token: string, options: EndedOptions): void;
  beganReplacing(seat: SeatName, token: string, options: BeginningOptions): void;
  endedReplacing(seat: SeatName, token: string, options: EndedOptions): void;
  clearedReplacing(seat: SeatName, token: string): void;
  hasAsked(seat: SeatName, token: string): boolean;
  isReady(seat: SeatName, options: { readonly token: string; readonly goneAfterMs: number }): boolean;
  livenessRefusal(
    seat: SeatName,
    options: { readonly token: string; readonly goneAfterMs: number },
  ): { readonly reason: string; readonly failureKind: "launcher-not-asking" } | undefined;
  wake(seat: SeatName, reply: PipeTakeResult): boolean;
  /** Answers the ask the process under `token` holds, and lets go of all it asked, once it has ended. */
  end(seat: SeatName, token: string): void;
  wait(
    seat: SeatName,
    options: { readonly token: string; readonly holdMs: number; readonly lost: AbortSignal | undefined },
  ): Promise<Result<PipeTakeResult, string>>;
}

/** An ask answered on a connection still open: its token, and when. */
interface Answered {
  readonly token: string;
  readonly at: number;
}

interface WaitContext {
  readonly clock: Pick<Clock, "monotonicMs" | "setTimer" | "clearTimer">;
  readonly asking: Map<SeatName, Asking>;
  readonly askedAt: Map<SeatName, Asked>;
  readonly answeredAt: Map<SeatName, Answered>;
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
      if (ctx.answeredAt.get(seat)?.token === options.token) {
        ctx.answeredAt.delete(seat);
      }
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
        ctx.answeredAt.set(seat, { token: options.token, at: ctx.clock.monotonicMs() });
        answer(EMPTY_INPUT);
      }
    });
    options.lost?.addEventListener("abort", onLost, { once: true });
    ctx.asking.set(seat, { timer, token: options.token, answer });
  });
}

/** Answers the seat's held ask with `reply`, noting it answered on an open connection; false when none is held. */
function wakeIn(ctx: WaitContext, seat: SeatName, reply: PipeTakeResult): boolean {
  const entry = ctx.asking.get(seat);
  if (entry === undefined) {
    return false;
  }
  ctx.asking.delete(seat);
  ctx.clock.clearTimer(entry.timer);
  ctx.answeredAt.set(seat, { token: entry.token, at: ctx.clock.monotonicMs() });
  entry.answer(reply);
  return true;
}

function isPresentIn(ctx: WaitContext, seat: SeatName, options: PresenceAsk): boolean {
  const { token, slackMs } = options;
  if (token === undefined) {
    return false;
  }
  if (ctx.asking.get(seat)?.token === token) {
    return true;
  }
  const answered = ctx.answeredAt.get(seat);
  return answered?.token === token && ctx.clock.monotonicMs() - answered.at < slackMs;
}

function retireAskingIn(ctx: Pick<WaitContext, "asking" | "wake">, seat: SeatName, token: string): void {
  if (ctx.asking.get(seat)?.token === token) {
    ctx.wake(seat, EMPTY_INPUT);
  }
}

function endIn(
  ctx: WaitContext,
  targets: ReturnType<typeof createTargetBook>,
  ended: { readonly seat: SeatName; readonly token: string },
): void {
  const { seat, token } = ended;
  retireAskingIn(ctx, seat, token);
  for (const kept of [ctx.askedAt, ctx.answeredAt]) {
    if (kept.get(seat)?.token === token) {
      kept.delete(seat);
    }
  }
  targets.forget(seat, token);
}

function targetWaitersOf(
  ctx: Pick<WaitContext, "asking" | "wake">,
  targets: ReturnType<typeof createTargetBook>,
  askedAt: Map<SeatName, Asked>,
  clock: Pick<Clock, "monotonicMs">,
): Pick<
  AskWaiters,
  | "recordAsk"
  | "targetOf"
  | "snapshot"
  | "lookup"
  | "isTargetPending"
  | "pendingSince"
  | "adoptedReplacing"
  | "beganReplacing"
  | "endedReplacing"
  | "clearedReplacing"
> {
  return {
    recordAsk: (seat: SeatName, ask: PipeAsk): "fresh" | "stale" => {
      const recorded = targets.recordAsk(seat, ask);
      if (recorded === "fresh") {
        askedAt.set(seat, { at: clock.monotonicMs(), token: ask.token });
      }
      return recorded;
    },
    targetOf: (seat: SeatName, token: string | undefined): PipeTarget | undefined =>
      targets.targetOf(seat, token),
    snapshot: (seat: SeatName, token: string | undefined): PipeTargetSnapshot =>
      targets.snapshot(seat, token),
    lookup: (
      seat: SeatName,
      token: string | undefined,
      options: { readonly generation: number },
    ): PipeTargetLookup => targets.lookup(seat, token, options),
    isTargetPending: (seat: SeatName, token: string | undefined): boolean => targets.isPending(seat, token),
    pendingSince: (seat: SeatName, token: string | undefined): number | undefined =>
      targets.pendingSince(seat, token),
    adoptedReplacing: (seat: SeatName, token: string, options: EndedOptions): void => {
      targets.adoptedReplace(seat, token, options);
      if (targets.isPending(seat, token)) {
        retireAskingIn(ctx, seat, token);
      }
    },
    beganReplacing: (seat: SeatName, token: string, options: BeginningOptions): void => {
      targets.beganReplace(seat, token, options);
      retireAskingIn(ctx, seat, token);
    },
    endedReplacing: (seat: SeatName, token: string, options: EndedOptions): void => {
      targets.endedReplace(seat, token, options);
      if (targets.isPending(seat, token)) {
        retireAskingIn(ctx, seat, token);
      }
    },
    clearedReplacing: (seat: SeatName, token: string): void => targets.clearedReplace(seat, token),
  };
}

function createAskWaiters(clock: Pick<Clock, "monotonicMs" | "setTimer" | "clearTimer">): AskWaiters {
  const asking = new Map<SeatName, Asking>();
  const askedAt = new Map<SeatName, Asked>();
  const answeredAt = new Map<SeatName, Answered>();
  const targets = createTargetBook(() => clock.monotonicMs());
  const ctx: WaitContext = {
    clock,
    asking,
    askedAt,
    answeredAt,
    wake: (seat: SeatName, reply: PipeTakeResult): boolean => wakeIn(ctx, seat, reply),
  };
  const { wake } = ctx;
  return {
    has: (seat: SeatName): boolean => asking.has(seat),
    isPresent: (seat: SeatName, options: PresenceAsk): boolean => isPresentIn(ctx, seat, options),
    tokenOf: (seat: SeatName): string | undefined => asking.get(seat)?.token,
    ...targetWaitersOf(ctx, targets, askedAt, clock),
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
    ): { readonly reason: string; readonly failureKind: "launcher-not-asking" } | undefined => {
      const asked = askedAt.get(seat);
      if (asked?.token !== options.token) {
        return {
          reason: "the seat's launcher has never asked for input, so it carries none",
          failureKind: "launcher-not-asking",
        };
      }
      if (!asking.has(seat) && clock.monotonicMs() - asked.at > options.goneAfterMs) {
        return {
          reason: `the seat's launcher has not asked for input in ${options.goneAfterMs} ms, so it carries none`,
          failureKind: "launcher-not-asking",
        };
      }
      return undefined;
    },
    wake,
    end: (seat: SeatName, token: string): void => endIn(ctx, targets, { seat, token }),
    wait: (
      seat: SeatName,
      options: { readonly token: string; readonly holdMs: number; readonly lost: AbortSignal | undefined },
    ): Promise<Result<PipeTakeResult, string>> => waitForAsk(ctx, seat, options),
  };
}

export type { AskWaiters };
export { createAskWaiters, EMPTY_INPUT };
