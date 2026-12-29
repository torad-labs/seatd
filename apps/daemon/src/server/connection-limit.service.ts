import type { ConnectionContext } from "./connection-context.types.ts";

/** Destroys the connection for breaking a cap, unless it is already ending. */
export function destroyForLimit(ctx: ConnectionContext): void {
  if (!ctx.isEnded) {
    ctx.steer.feed({ kind: "limitExceeded" });
  }
}
