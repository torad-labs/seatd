import { glyphsOf } from "./glyphs.policy.ts";
import type { Look } from "./look.policy.ts";
import { toned } from "./paint.policy.ts";
import type { Piece, Tone } from "./rich-line.types.ts";

/** The cells a bar's track takes, its end mark not counted, where the caller names no other width. */
const TRACK_CELLS = 20;

/** The cell of a track of `cells` a figure falls in, out of the scale the track stands for. */
function cellAt(figure: number, track: { readonly scale: number; readonly cells: number }): number {
  return Math.min(track.cells, Math.round((figure / track.scale) * track.cells));
}

/** A bar's fill is well below its soft cap, waits past it, and is wrong at its hard one. */
function fillTone(input: {
  readonly used: number;
  readonly soft: number | undefined;
  readonly hard: number | undefined;
}): Extract<Tone, "bad" | "warn" | "good"> {
  if (input.hard !== undefined && input.used >= input.hard) {
    return "bad";
  }
  if (input.soft !== undefined && input.used >= input.soft) {
    return "warn";
  }
  return "good";
}

/**
 * A bar of what is used against its caps: the track stands for the hard cap, or the soft one where only that is
 * set, filled as far as the use reaches. A soft cap below the hard one is marked where it falls in the track, and
 * the track ends in the mark of the cap it stands for. With neither cap there is nothing to draw against, and the
 * bar is no pieces at all. The track takes 20 cells, or the `cells` given.
 */
export function meterPieces(input: {
  readonly used: number;
  readonly soft?: number | undefined;
  readonly hard?: number | undefined;
  readonly look: Look;
  readonly cells?: number | undefined;
}): Piece[] {
  const { used, soft, hard } = input;
  const scale = hard ?? soft;
  if (scale === undefined || scale <= 0) {
    return [];
  }
  const cells = input.cells ?? TRACK_CELLS;
  const { bar } = glyphsOf(input.look);
  const filled = cellAt(used, { scale, cells });
  const pieces: Piece[] = [];
  const track = (from: number, to: number): void => {
    const full = Math.max(0, Math.min(to, filled) - from);
    if (full > 0) {
      pieces.push(toned(fillTone({ used, soft, hard }), bar.full.repeat(full)));
    }
    if (to - from - full > 0) {
      pieces.push(toned("dim", bar.empty.repeat(to - from - full)));
    }
  };
  if (hard !== undefined && soft !== undefined && soft < hard) {
    const mark = Math.min(cells - 1, cellAt(soft, { scale, cells }));
    track(0, mark);
    pieces.push(toned("warn", bar.softCap));
    track(mark + 1, cells);
  } else {
    track(0, cells);
  }
  if (hard === undefined) {
    pieces.push(toned("warn", bar.softCap));
  } else {
    pieces.push(toned("bad", bar.hardCap));
  }
  return pieces;
}
