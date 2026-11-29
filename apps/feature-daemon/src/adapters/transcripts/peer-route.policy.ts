import { isPipeBridgeRecord, isStreamJsonRecord } from "./process-reads.policy.ts";

/** How the daemon reaches the session a record registers: the seat's pipe input, or the socket the record names. */
type PeerRoute = "pipe" | "socket";

/**
 * The one route a session record belongs to, so that no message is ever given by two.
 *
 * - The `seatd-pipe` bridge's record (`bridge: "seatd-pipe"`) is the pipe input's, whatever else it names. The bridge
 *   serves Claude Code's peer socket for other senders and names it in its record so they find it, but it cannot
 *   read who connected (Bun has no `SO_PEERCRED`). Through the seat's pipe input the daemon stamps the origin it
 *   verified itself, which is what its transcript receipt reads (37-splice-bundled-seatd.md section 8).
 * - Any other record that names a socket or a peer protocol is the socket's: Claude Code verifies its sender there.
 * - A record of a session another program drives over stream-json that names neither is the pipe input's.
 * - Every other record has no route: a terminal session still booting is never written to as a pipe seat's program.
 */
export function peerRouteOf(record: Readonly<Record<string, unknown>>): PeerRoute | undefined {
  if (isPipeBridgeRecord(record)) {
    return "pipe";
  }
  if (record.messagingSocketPath !== undefined || record.peerProtocol !== undefined) {
    return "socket";
  }
  if (isStreamJsonRecord(record)) {
    return "pipe";
  }
  return undefined;
}
