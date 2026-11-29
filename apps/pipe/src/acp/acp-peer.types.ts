type PeerEnv = Readonly<Record<string, string | undefined>>;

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

interface PeerWireReceipt {
  readonly kind: "receipt";
  readonly id: string | undefined;
  readonly address: string | undefined;
  readonly status: PeerStatus | "held" | "expired";
  readonly detail: string | undefined;
}

interface PeerDelivery {
  isExpired(): boolean;
  onDrop(observe: (detail: string) => void): void;
  /**
   * Writes the message's transcript record, then gives it to `agy`: the receipt says `delivered` only once `give`
   * took it, and a `give` that cannot take it now leaves the message waiting, its record kept. True once given.
   */
  deliver(record: () => Promise<void>, give: () => boolean): Promise<boolean>;
  drop(detail: string): void;
}

interface PeerInbox {
  readonly socketPath: string;
  beginShutdown(): void;
  close(): Promise<void>;
  /** Stops listening and removes the socket and key synchronously, waiting for no receipt, for a forced exit. */
  closeSync?(): void;
}

interface PeerInboxOptions {
  enqueue(text: PeerWireMessage, delivery: PeerDelivery): void;
  log(line: string): void;
}

interface PeerEdges {
  readonly peerEnv?: PeerEnv;
  openPeerInbox?(env: PeerEnv, options: PeerInboxOptions): Promise<PeerInbox | undefined>;
}

export type {
  PeerDelivery,
  PeerEdges,
  PeerEnv,
  PeerInbox,
  PeerInboxOptions,
  PeerOutcome,
  PeerStatus,
  PeerWireMessage,
  PeerWireReceipt,
};
