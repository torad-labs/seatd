/**
 * An episode's labels: string keys to string values, stamped at spawn and handed back on a
 * detailed exit (17-evaluation-layer.md section 1). The map is opaque: the protocol parse bounds
 * it, and the core reads one key, `episodeLabel`, the label protocol 1 gave meaning before the map
 * existed. Every other key is carried, never interpreted.
 */
export type LabelMap = Readonly<Record<string, string>>;

/** The map a spawn that named no labels is stamped with. */
export const NO_LABELS: LabelMap = Object.freeze({});

/** Whether the map holds no entries, so its stamp writes no journal line. */
export function isLabelMapEmpty(labels: LabelMap): boolean {
  return Object.keys(labels).length === 0;
}
