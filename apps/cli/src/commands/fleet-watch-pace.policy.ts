/** The least a watch waits between two reads of the fleet while it holds a connection, and the first wait to reconnect. */
const MIN_REFRESH_MS = 250;
/** The longest a watch waits between two tries to reconnect. */
const MAX_RECONNECT_MS = 4000;

/**
 * How long a watch waits before its next try, and what its next wait to reconnect is. While it holds a connection it
 * waits what is left of a refresh interval, since the read itself took part of it. Without one it waits its reconnect
 * wait, which doubles each time up to a cap, so a daemon that is gone is not asked again at the pace of a live one.
 */
function paceOf(input: {
  readonly connection: object | undefined;
  readonly elapsedMs: number;
  readonly reconnectMs: number;
}): { readonly waitMs: number; readonly reconnectMs: number } {
  if (input.connection !== undefined) {
    return { waitMs: Math.max(0, MIN_REFRESH_MS - input.elapsedMs), reconnectMs: input.reconnectMs };
  }
  return {
    waitMs: input.reconnectMs,
    reconnectMs: Math.min(MAX_RECONNECT_MS, input.reconnectMs * 2),
  };
}

export { MIN_REFRESH_MS, paceOf };
