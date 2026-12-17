import { seatOf } from "@seatd/protocol/seatd-environment";
import type { Environment } from "@seatd/protocol/variable-names";
import { PEER_PROTOCOL } from "./acp-peer-wire.policy.ts";

/** What a launcher says of the daemon holding the seat: `on` to name the peer socket in the record, `off` not to. */
type PeerSocketMode = "on" | "off";

/**
 * Whether the session record names the socket this bridge serves. Splice's `splice peer` and a Claude Code session's
 * own messaging find a session by the record and nothing else, so naming it is what makes this session reachable.
 * seatd's own daemon reads the same record: it reaches its own bridge through the seat's pipe input, where it stamps
 * the sender's verified identity, and it knows that bridge by the record's `bridge` mark. A daemon from before that
 * rule knows only the socket, so it would deliver there, lose the verified identity, and hold the seat's one
 * outstanding message until the confirmation window ends. Its launcher advertises nothing, says nothing here, and
 * the record stays as such a daemon has always read it (37-splice-bundled-seatd.md section 8).
 */
function canNamePeerSocket(options: {
  readonly mode: PeerSocketMode | undefined;
  /**
   * This process's environment, whose seat, under either of its names (`seatOf`), says a daemon may hold it but never
   * which daemon.
   */
  readonly env: Environment;
}): boolean {
  if (options.mode !== undefined) {
    return options.mode === "on";
  }
  return seatOf(options.env) === undefined;
}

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

export type { PeerSocketMode };
export { canNamePeerSocket, peerRecordFields };
