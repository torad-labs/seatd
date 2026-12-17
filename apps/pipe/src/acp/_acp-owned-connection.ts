import { type End, own } from "./_acp-owned-processes.ts";
import type { AcpConnection } from "./acp.types.ts";
import { type AgyChildren, createAgyChildren } from "./acp-agy-children.adapter.ts";
import { createBunAcpConnection } from "./acp-channel.adapter.ts";

/*
 * A real connection to a real agent process of a test's own (`createBunAcpConnection`), registered to be ended with
 * the test file when its test never reached its `finally` (`_acp-owned-processes.ts`). The agent is held by children
 * of this connection's own, so that ending it kills this agent alone, never another test's, and kills it outright:
 * an agent that ignores the signal a close sends goes on after it.
 */

type ConnectionOptions = Parameters<typeof createBunAcpConnection>[1];
type Launch = Parameters<typeof createBunAcpConnection>[0];

interface OwnedConnection {
  readonly connection: AcpConnection | undefined;
  readonly reason: string;
  readonly children: AgyChildren;
  /** Closes the connection and kills its agent, now. */
  readonly end: End;
}

/** Starts the agent as the channel does, and takes it as the test's own from the statement that started it. */
function openOwnedConnection(launch: Launch, options: Omit<ConnectionOptions, "children">): OwnedConnection {
  const children = createAgyChildren((): void => undefined);
  const started = createBunAcpConnection(launch, { ...options, children });
  const end = own(() => {
    started.connection?.close();
    children.endAll();
  });
  return { ...started, children, end };
}

export type { OwnedConnection };
export { openOwnedConnection };
