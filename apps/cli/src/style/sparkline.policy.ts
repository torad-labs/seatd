import type { Look } from "./look.policy.ts";

/** The heights a sparkline's cells take, lowest first. */
const UNICODE_LEVELS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"] as const;
const ASCII_LEVELS = ["_", ".", "-", "~", "=", "*", "#"] as const;

/**
 * The last `cells` figures as a sparkline, oldest first, one cell for each, each as high as it stands against
 * `top`, or against the highest of them where no top is given. A figure of nothing is the lowest cell, so every
 * figure has its cell.
 */
function sparkline(
  figures: readonly number[],
  input: { readonly cells: number; readonly top?: number; readonly look: Look },
): string {
  const shown = figures.slice(-input.cells);
  let levels: readonly string[] = UNICODE_LEVELS;
  if (input.look.isAscii) {
    levels = ASCII_LEVELS;
  }
  const scale = input.top ?? Math.max(0, ...shown);
  return shown
    .map((figure): string => {
      let level = 0;
      if (scale > 0 && figure > 0) {
        level = Math.round((Math.min(figure, scale) / scale) * (levels.length - 1));
      }
      return levels[level] ?? "";
    })
    .join("");
}

export { sparkline };
