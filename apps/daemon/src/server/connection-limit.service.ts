import type { ConnectionLimit } from "./connection.types.ts";
import type { ConnectionContext } from "./connection-context.types.ts";

/** Destroys the connection for breaking a cap, unless it is already ending. */
export function destroyForLimit(ctx: ConnectionContext, limit: ConnectionLimit): void {
  if (!ctx.isEnded) {
    ctx.steer.feed({ kind: "limitExceeded", limit });
  }
}
