interface PeerDelivery {
  isDropped(): boolean;
  onDrop(observe: (detail: string) => void): void;
  /**
   * Writes the message's transcript record, then gives it to `agy`: the receipt says `delivered` only once `give`
   * took it, and a `give` that cannot take it now leaves the message waiting, its record kept. True once given.
   */
  deliver(record: () => Promise<void>, give: () => boolean): Promise<boolean>;
  drop(detail: string): void;
}

interface PeerWireMessage {
  readonly kind: "message";
  readonly id?: string | undefined;
  readonly address?: string | undefined;
  readonly name?: string | undefined;
  readonly text: string;
}

type PeerStatus = "delivered" | "dropped" | "refused" | "denied";

interface PeerOutcome {
  readonly status: PeerStatus;
  readonly detail?: string | undefined;
}

interface PeerInbox {
  readonly socketPath: string;
  /** Stops listening and removes the socket and key, then waits for the receipts still being written. */
  close(): Promise<void>;
  /** Stops listening and removes the socket and key synchronously, waiting for no receipt, for a forced exit. */
  closeSync(): void;
}

export type { PeerDelivery, PeerInbox, PeerOutcome, PeerWireMessage };
