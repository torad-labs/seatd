import type { ActiveStream, ConnectionContext } from "./connection-context.types.ts";

/** Forgets one stream and drops its screen revision watch. */
export function removeStream(ctx: ConnectionContext, stream: ActiveStream): void {
  const index = ctx.streams.indexOf(stream);
  if (index >= 0) {
    ctx.streams.splice(index, 1);
  }
  stream.disposeObserver?.();
  stream.disposeObserver = undefined;
}

/**
 * Forgets every stream registered past `mark`: a setup that threw pushed its stream before
 * subscribing, so what it left is a half-registered ghost. Each loses its subscription and its watch.
 */
export function dropStreamsPast(ctx: ConnectionContext, mark: number): void {
  for (const late of ctx.streams.splice(mark)) {
    late.subscription?.unsubscribe();
    late.disposeObserver?.();
    late.disposeObserver = undefined;
  }
}

/** Ends one stream where it stands and hands the idle lease back when it was the last. */
export function teardownStream(ctx: ConnectionContext, stream: ActiveStream): void {
  stream.isGone = true;
  stream.subscription?.unsubscribe();
  stream.subscription = undefined;
  removeStream(ctx, stream);
  if (ctx.streams.length === 0 && ctx.state.kind === "streaming" && !ctx.isEnded && !ctx.hasReleased) {
    ctx.steer.feed({ kind: "lastObserverGone" });
  }
}
