/**
 * What a connection writes to. The same shape as the server's socket Transport, so the root adapts that one:
 * `write` returns how many bytes it took, `end` flushes and closes, `destroy` drops whatever is still pending.
 */
export interface InboxTransport {
  write(bytes: Uint8Array): number;
  end(): void;
  destroy(): void;
}
