import type { EpisodeId } from "#kernel/episode-id.ts";
import type { SeatName } from "#kernel/seat-name.ts";

/**
 * The attribution a human write leaves before it reaches the PTY. The writer owns
 * coalescing, not the repository: one `attach_write` per principal and episode
 * (08-repositories-and-storage.md, "The coalescing rules stay with the writer").
 * The operation is synchronous — a prepared insert in WAL mode costs microseconds and
 * never runs on the output path — and it fails closed: a storage failure must
 * refuse the write, never let the bytes through.
 */
export interface AttributionRequest {
  readonly seat: SeatName;
  readonly episode: EpisodeId;
  /** The attach token's mint id, the last segment of the `attach:<seat>:<mint>` principal. */
  readonly principalMintId: string;
  /** Decoded byte count, never the keystroke content. */
  readonly byteCount: number;
}

/**
 * What the server needs to attribute a human attach write. Declared here in the
 * server's own words (05-ports.md): the verb handler journals the mint identity
 * and byte count before the PTY write, and the repository only stores what the
 * writer gives it. A throw means the journal could not be written and the write
 * must be refused.
 */
export interface ServerAttribution {
  recordAttachWrite(request: AttributionRequest): void;
  /**
   * The attach principal's connection is gone. An attach token opens one connection and dies in
   * the act, so that principal can never write again, and the writer forgets what it coalesced
   * for it.
   */
  releaseAttachPrincipal(principal: { readonly seat: SeatName; readonly mintId: string }): void;
}
