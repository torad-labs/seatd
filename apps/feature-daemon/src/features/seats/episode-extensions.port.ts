import type { EpisodeId } from "#kernel/episode-id.ts";
import type { LabelMap } from "#kernel/label-map.ts";
import type { SeatName } from "#kernel/seat-name.ts";

/**
 * Fields a spawn's reply carries after the core's keys, in order, each a wire key and its string
 * value (17-evaluation-layer.md section 6.3). No shipped extension adds one.
 */
export type ReplyFields = readonly (readonly [key: string, value: string])[];

/** No field: what an episode answers when no extension runs, or none has a field for it. */
export const NO_REPLY_FIELDS: ReplyFields = Object.freeze([]);

/**
 * What seats needs from the extensions the daemon runs: one call for every episode that opened,
 * after its screen, whose answer the spawn reply appends. With no extension the root passes one
 * that answers no field. A throw is the spawn's bookkeeping failing, as the episode's own stamp's is.
 */
export interface EpisodeExtensions {
  opened(episode: EpisodeId, opening: { readonly seat: SeatName; readonly labels: LabelMap }): ReplyFields;
}

/** What seats is given when no extension runs: every episode answers no field. */
export const NO_EPISODE_EXTENSIONS: EpisodeExtensions = Object.freeze({ opened: () => NO_REPLY_FIELDS });
