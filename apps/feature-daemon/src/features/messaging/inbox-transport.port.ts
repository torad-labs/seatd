import type { SenderEvidence } from "#kernel/launcher.repository.ts";
/**
 * What a connection writes to. The same shape as the server's socket Transport, so the root adapts that one:
 * `write` returns how many bytes it took, `end` flushes and closes, `destroy` drops whatever is still pending.
 */
export interface InboxTransport {
  senderPeer?(): SenderEvidence | undefined;
  write(bytes: Uint8Array): number;
  end(): void;
  destroy(): void;
}
