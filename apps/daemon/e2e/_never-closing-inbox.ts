import { createUnixSocketListener } from "#adapters/unix-socket/socket-listener.adapter.ts";
import type { InboxConnectionHandler, InboxListener } from "#features/messaging/inbox-listener.port.ts";
import { parseAbsolutePath } from "#kernel/absolute-path.ts";
import { err, ok } from "#kernel/result.ts";

/** The real inbox sockets, whose close never finishes, as a peer that holds its end would leave it. */
export function neverClosing(): InboxListener {
  const sockets = createUnixSocketListener();
  return {
    listen: async (path: string, handler: InboxConnectionHandler): ReturnType<InboxListener["listen"]> => {
      const socketPath = parseAbsolutePath(path);
      if (!socketPath.ok) {
        return err({ path, detail: "the inbox socket path is not absolute" });
      }
      const bound = await sockets.listen({ socketPath: socketPath.value, handler });
      if (!bound.ok) {
        return err({ path, detail: bound.error.reason });
      }
      return ok({
        stop: (): Promise<void> => bound.value.stop().then(() => new Promise<void>(() => undefined)),
      });
    },
  };
}
