declare const episodeIdBrand: unique symbol;

/** The row id of an episode in `seatd.db` (docs/architecture.md, `episodes.id`). */
export type EpisodeId = number & { readonly [episodeIdBrand]: "EpisodeId" };

export function isEpisodeId(value: unknown): value is EpisodeId {
  return Number.isSafeInteger(value) && Number(value) >= 1;
}

/** The number as the id of an episode. It throws for one that no episode can have. */
export function episodeIdOf(value: number): EpisodeId {
  if (!isEpisodeId(value)) {
    throw new Error(`${value} is not an episode id`);
  }
  return value;
}
