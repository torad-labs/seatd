import type { InboxTransport } from "./inbox-transport.port.ts";

/** A transport at the socket's edge for tests: it takes what it is allowed to, and keeps what it took. */
interface InboxTransportMemory extends InboxTransport {
  /** Every complete line written so far, parsed as JSON. */
  lines(): readonly unknown[];
  readonly state: { hasEnded: boolean; hasBeenDestroyed: boolean };
  /** From now on it takes at most this many bytes a write, 0 to take nothing until released. */
  limit(bytesPerWrite: number): void;
  /** Takes everything again. */
  release(): void;
}

function createInboxTransportMemory(): InboxTransportMemory {
  const state = { hasEnded: false, hasBeenDestroyed: false };
  let written = "";
  let limit = Number.POSITIVE_INFINITY;
  const decoder = new TextDecoder();
  return {
    state,
    write: (bytes: Uint8Array): number => {
      const took = Math.min(bytes.byteLength, limit);
      written += decoder.decode(bytes.slice(0, took), { stream: true });
      return took;
    },
    end: (): void => {
      state.hasEnded = true;
    },
    destroy: (): void => {
      state.hasBeenDestroyed = true;
    },
    lines: (): readonly unknown[] =>
      written
        .split("\n")
        .filter((line) => line !== "")
        .map((line): unknown => JSON.parse(line)),
    limit: (bytesPerWrite: number): void => {
      limit = bytesPerWrite;
    },
    release: (): void => {
      limit = Number.POSITIVE_INFINITY;
    },
  };
}

export { createInboxTransportMemory, type InboxTransportMemory };
