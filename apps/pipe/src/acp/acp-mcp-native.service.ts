import { atChangeBoundary } from "./acp-change-boundary.service.ts";
import { controlError, controlOk } from "./acp-control-frames.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import { unwaitedWatchOf } from "./acp-mcp-status.policy.ts";
import { warnPerson } from "./acp-person-notice.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";

/** A native server is absent from the hot-reload directory. Only a new owner reads its configuration. */
function reconnectNative(
  state: AcpSessionState,
  live: NonNullable<AcpSessionState["live"]>,
  name: string,
  id: string,
): void {
  const { connection, mcpWatches } = live;
  const previous = mcpWatches.get(name);
  const pending = {
    isNativeReconnect: true,
    since: Number.POSITIVE_INFINITY,
    settledAt: Number.POSITIVE_INFINITY,
  };
  mcpWatches.set(name, pending);
  atChangeBoundary(state, live, {
    label: `reconnect ${name}`,
    cancel: (): void => {
      if (mcpWatches.get(name) === pending) {
        if (previous === undefined) {
          mcpWatches.delete(name);
        } else {
          mcpWatches.set(name, previous);
        }
      }
      state.deps.writeLine(
        controlError(id, `Reconnect cancelled for ${name}. The current connection was kept.`),
      );
    },
    apply: (): void => {
      state.deps.writeLine(controlOk(id, { status: "pending", serverName: name }));
      // The new agy owns every direct connection. Discard all old results and invalidate
      // callbacks still in flight, including those for a different server.
      for (const [server, watch] of mcpWatches) {
        if (server !== name && Number.isFinite(watch.since)) {
          mcpWatches.set(server, { ...watch, confirmedHere: undefined });
        }
      }
      const opened =
        connection.reopenNative?.(() => state.deps.now()) ??
        Promise.reject(new Error("This connection has no native restart operation."));
      void opened
        .then((at: number): void => {
          if (mcpWatches.get(name) === pending) {
            mcpWatches.set(name, {
              since: at,
              settledAt: unwaitedWatchOf(state.deps.now()).settledAt,
              isNativeReconnect: true,
            });
          }
        })
        .catch((error: unknown): void => {
          if (state.live === live && !state.isClosed && mcpWatches.get(name) === pending) {
            mcpWatches.set(name, { ...pending, settledAt: 0 });
            warnPerson(
              state,
              `Gemini could not reconnect ${name}. ${describeError(error)}. Use Reconnect to try again.`,
            );
          }
        });
    },
  });
}

export { reconnectNative };
