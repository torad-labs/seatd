import type { Result } from "#kernel/result.ts";
import type { InboxConnection } from "./inbox-connection.service.ts";
import type { InboxTransport } from "./inbox-transport.port.ts";

/** What a listener calls on a connection: the same three the server's socket hooks have. */
type InboxConnectionHooks = Pick<InboxConnection, "closed" | "drained" | "received">;

/** Builds the hooks for one accepted connection. */
export interface InboxConnectionHandler {
  opened(transport: InboxTransport): InboxConnectionHooks;
}

/** A bound inbox socket. `stop` unbinds; open connections keep theirs until the owner ends them. */
export interface RunningInboxListener {
  stop(): Promise<void>;
}

/**
 * Binds one unix socket. The same shape as the server's SocketListener, so the root adapts that one. A refusal
 * carries the path and why.
 */
export interface InboxListener {
  listen(
    path: string,
    handler: InboxConnectionHandler,
  ): Promise<Result<RunningInboxListener, { readonly path: string; readonly detail: string }>>;
}

export type { InboxConnectionHooks };
