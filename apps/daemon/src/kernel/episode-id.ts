declare const episodeIdBrand: unique symbol;

/** The row id of an episode in `seatd.db` (docs/architecture.md, `episodes.id`). */
export type EpisodeId = number & { readonly [episodeIdBrand]: "EpisodeId" };
