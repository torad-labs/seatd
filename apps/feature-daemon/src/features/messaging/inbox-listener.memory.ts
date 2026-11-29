import { err, ok, type Result } from "#kernel/result.ts";
import type {
  InboxConnectionHandler,
  InboxConnectionHooks,
  InboxListener,
  RunningInboxListener,
} from "./inbox-listener.port.ts";
import type { InboxTransport } from "./inbox-transport.port.ts";

/** An in-memory listener: `connect` is a test opening a connection, as a real socket's accept does. */
interface InboxListenerMemory extends InboxListener {
  /** The paths bound now. */
  bound(): readonly string[];
  /** The next bind of this path fails once, as a path in use or a folder gone would. */
  failNextBind(path: string): void;
  connect(path: string, transport: InboxTransport): InboxConnectionHooks | undefined;
}

function createInboxListenerMemory(): InboxListenerMemory {
  const listeners = new Map<string, InboxConnectionHandler>();
  const failing = new Set<string>();
  return {
    bound: (): readonly string[] => [...listeners.keys()],
    failNextBind: (path: string): void => {
      failing.add(path);
    },
    listen: (
      path: string,
      handler: InboxConnectionHandler,
    ): Promise<Result<RunningInboxListener, { readonly path: string; readonly detail: string }>> => {
      if (failing.delete(path)) {
        return Promise.resolve(err({ path, detail: "the path could not be bound" }));
      }
      listeners.set(path, handler);
      return Promise.resolve(
        ok({
          stop: (): Promise<void> => {
            listeners.delete(path);
            return Promise.resolve();
          },
        }),
      );
    },
    connect: (path: string, transport: InboxTransport): InboxConnectionHooks | undefined =>
      listeners.get(path)?.opened(transport),
  };
}

export { createInboxListenerMemory };
