import type { ConnectionContext, TimerName } from "./connection-context.types.ts";

function armTimer(ctx: ConnectionContext, name: "auth" | "idle", ms: number, run: () => void): void {
  clearTimerNamed(ctx, name);
  const id = ctx.clock.setTimer(ms, (): void => {
    ctx.timers[name] = undefined;
    run();
  });
  ctx.timers[name] = id;
}

/** Cancels the named timer if it is armed. */
export function clearTimerNamed(ctx: ConnectionContext, name: TimerName): void {
  const armed = ctx.timers[name];
  if (armed !== undefined) {
    ctx.clock.clearTimer(armed);
    ctx.timers[name] = undefined;
  }
}

/** Arms the deadline for the first frame to authenticate the peer. */
export function armAuthDeadline(ctx: ConnectionContext, ms: number): void {
  armTimer(ctx, "auth", ms, (): void => {
    ctx.steer.feed({ kind: "authDeadline" });
  });
}

/** Arms the lease an authenticated connection may sit idle for. */
export function armIdleLease(ctx: ConnectionContext, ms: number): void {
  armTimer(ctx, "idle", ms, (): void => {
    ctx.steer.feed({ kind: "idleDeadline" });
  });
}
