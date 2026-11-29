import type { EpisodeId } from "#kernel/episode-id.ts";

/**
 * The generation the calling connection owns, so that losing the connection ends it; none when the caller asked
 * for a detached one, which outlives its connection and is taken over by the next daemon.
 */
export function connectionOwned(
  options: { readonly isDetached?: boolean },
  episode: EpisodeId | undefined,
): EpisodeId | undefined {
  if (options.isDetached === true) {
    return undefined;
  }
  return episode;
}
