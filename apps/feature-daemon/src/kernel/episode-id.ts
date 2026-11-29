declare const episodeIdBrand: unique symbol;

/** The row id of an episode in `seatd.db` (08-repositories-and-storage.md, `episodes.id`). */
export type EpisodeId = number & { readonly [episodeIdBrand]: "EpisodeId" };
