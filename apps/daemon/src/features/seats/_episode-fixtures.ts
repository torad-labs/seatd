import { type LabelMap, NO_LABELS } from "#kernel/label-map.ts";
import type { TerminalStamp } from "./episode.repository.ts";

export const KILLED: TerminalStamp = { reason: "killed", at: 2000, exit: undefined, cause: undefined };

/** The labels a spawn stamps on an episode it gave `label`. */
export function labelsFor(label: string | undefined): LabelMap {
  if (label === undefined) {
    return NO_LABELS;
  }
  return { episodeLabel: label };
}
