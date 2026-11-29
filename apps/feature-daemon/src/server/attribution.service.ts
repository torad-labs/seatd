import type { EpisodeId } from "#kernel/episode-id.ts";
import type { JournalRepository } from "#kernel/journal.repository.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { AttributionRequest, ServerAttribution } from "./attribution.port.ts";

interface AttachPrincipal {
  readonly seat: SeatName;
  readonly mintId: string;
}

export interface ServerAttributionDeps {
  readonly journal: JournalRepository;
}

/**
 * The attribution writer over the durable journal. Coalescing lives here, with the writer: one
 * `attach_write` per principal and episode (08-repositories-and-storage.md), carrying the first
 * write's byte count. The marker is recorded only after the append succeeds, so a failed journal
 * leaves no marker and a retry still fails closed.
 *
 * Markers are kept per attach principal and dropped when its connection closes. An attach token is
 * single use, so a released principal never writes again, and the markers are bounded by the live
 * attach connections. No live principal's marker is ever evicted, so the one-row rule holds however
 * many principals are writing at once. The legacy prunes its markers by live episode label instead
 * (`server/Dispatch.kt:767-768`).
 */
export function createServerAttribution(deps: ServerAttributionDeps): ServerAttribution {
  const { journal } = deps;
  /** The episodes each live attach principal has been journaled for, keyed `<seat>:<mintId>`. */
  const attributed = new Map<string, Set<EpisodeId>>();

  function principalKey(principal: AttachPrincipal): string {
    return `${principal.seat}:${principal.mintId}`;
  }

  return {
    recordAttachWrite(request: AttributionRequest): void {
      const key = principalKey({ seat: request.seat, mintId: request.principalMintId });
      const episodes = attributed.get(key);
      if (episodes?.has(request.episode) === true) {
        return;
      }
      journal.append({
        kind: "attach_write",
        seat: request.seat,
        episode: request.episode,
        body: { principalMintId: request.principalMintId, byteCount: request.byteCount },
      });
      if (episodes === undefined) {
        attributed.set(key, new Set([request.episode]));
        return;
      }
      episodes.add(request.episode);
    },

    releaseAttachPrincipal(principal: AttachPrincipal): void {
      attributed.delete(principalKey(principal));
    },
  };
}
