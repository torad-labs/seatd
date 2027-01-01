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

export type { PeerDelivery };
