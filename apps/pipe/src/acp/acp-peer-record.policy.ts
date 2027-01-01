import { PEER_PROTOCOL } from "./acp-peer-wire.policy.ts";

/**
 * What the record says so a peer can reach the session: the socket the bridge serves and the protocol it speaks,
 * with the process's own identity. A bridge whose record names no socket is reached through the seat's pipe input
 * alone, as it was before `pipe-peer-socket`.
 *
 * A peer addresses a session by its name (`CLAUDE_CODE_SESSION_NAME`, which Claude Code writes into its own record),
 * so a record that names a socket carries the name too. Without it the session is listed under no name, and a
 * message to that name goes to whichever other session last held it.
 */
function peerRecordFields(options: {
  readonly socketPath: string | undefined;
  readonly procStart: string | undefined;
  readonly pidDomain: string | undefined;
  /** The session's name and when it took it, for a record that names a socket. */
  readonly named?: { readonly name: string | undefined; readonly since: number };
}): Record<string, string | number> {
  const fields: Record<string, string | number> = {};
  if (options.procStart !== undefined) {
    fields.procStart = options.procStart;
  }
  if (options.pidDomain !== undefined) {
    fields.pidDomain = options.pidDomain;
  }
  if (options.socketPath !== undefined) {
    fields.messagingSocketPath = options.socketPath;
    fields.peerProtocol = PEER_PROTOCOL;
    const name = options.named?.name?.trim() ?? "";
    if (options.named !== undefined && name.length > 0) {
      fields.name = name;
      fields.nameSince = options.named.since;
    }
  }
  return fields;
}

export { peerRecordFields };
