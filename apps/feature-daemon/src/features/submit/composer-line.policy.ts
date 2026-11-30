import type { InputComposer } from "#kernel/input-box.ts";
import { cellsSpelling, countDimGlyphs } from "./input-cells.policy.ts";
import type { InputCells, InputLine } from "./submit.types.ts";

interface ComposerReading {
  readCells(): InputCells;
  readonly composer: InputComposer;
}

/** The live composer's text and where on the frame it starts. */
interface ComposerMatch {
  readonly input: string;
  readonly start: number;
}

/**
 * The lowest match on the frame of a pattern that names an `input` capture; undefined when none matches.
 * A pattern compiled without the `d` and `g` flags cannot say where its capture is, and finds nothing.
 */
function liveComposerOf(text: string, composer: InputComposer): ComposerMatch | undefined {
  let live: ComposerMatch | undefined;
  for (const pattern of composer.patterns.filter((candidate) => candidate.global && candidate.hasIndices)) {
    for (const match of text.matchAll(pattern)) {
      const input = match.groups?.input;
      const span = match.indices?.groups?.input;
      if (input !== undefined && span !== undefined && (live === undefined || span[0] > live.start)) {
        live = { input, start: span[0] };
      }
    }
  }
  return live;
}

/**
 * The typed composer that ends the frame, when the harness describes one: only blank rows may follow its match, so
 * a turn in the scrollback or a menu drawn above or in place of the composer is never taken for it.
 */
function typedComposerOf(text: string, composer: InputComposer): ComposerMatch | undefined {
  const pattern = composer.typedComposer;
  if (pattern === undefined || !(pattern.global && pattern.hasIndices)) {
    return undefined;
  }
  for (const match of text.matchAll(pattern)) {
    const input = match.groups?.input;
    const span = match.indices?.groups?.input;
    const isAtBottom = text.slice(match.index + match[0].length).trim().length === 0;
    if (input !== undefined && span !== undefined && isAtBottom) {
      return { input, start: span[0] };
    }
  }
  return undefined;
}

/**
 * Every glyph of the composer's text is drawn dim, row by row from where it starts, but for the cursor
 * a harness draws itself, inverse over the first (`countDimGlyphs`), and there is at least one. Cells that are not there, or that do not spell the frame's text, are not dim.
 */
function isComposerDim(cells: InputCells, text: string, live: ComposerMatch): boolean {
  const before = text.slice(0, live.start);
  const firstRow = before.split("\n").length - 1;
  const lead = before.slice(before.lastIndexOf("\n") + 1);
  let glyphs = 0;
  for (const [offset, piece] of live.input.split("\n").entries()) {
    const drawn = cells[firstRow + offset] ?? [];
    let leader = "";
    if (offset === 0) {
      leader = lead;
    }
    const skipped = cellsSpelling(drawn, leader);
    const rest = drawn.slice(skipped ?? drawn.length);
    const taken = cellsSpelling(rest, piece);
    const rowGlyphs = countDimGlyphs(rest.slice(0, taken ?? 0), { isAtStart: offset === 0 });
    if (skipped === undefined || taken === undefined || rowGlyphs === undefined) {
      return false;
    }
    glyphs += rowGlyphs;
  }
  return glyphs > 0;
}

/** Whether the composer's text is the placeholder, drawn dim as only an empty composer draws it. */
function showsPlaceholder(text: string, live: ComposerMatch, options: ComposerReading): boolean {
  const { placeholder } = options.composer;
  placeholder.lastIndex = 0;
  return placeholder.test(live.input) && isComposerDim(options.readCells(), text, live);
}

/**
 * The composer a harness's screen-state rules mark, its text without the rows around it; the empty
 * composer's placeholder, drawn dim, reads empty. Where no rule finds it, the typed composer at the frame's
 * bottom, which only typed text draws: it never reads empty, and its dim placeholder, with the footer an empty
 * composer shows missing, is no reading at all. Undefined when neither finds it, or it holds nothing but
 * whitespace, which is no evidence that it is empty.
 */
export function readComposer(rows: readonly string[], options: ComposerReading): InputLine | undefined {
  const text = rows.join("\n");
  const live = liveComposerOf(text, options.composer);
  if (live !== undefined) {
    if (live.input.trim().length === 0) {
      return undefined;
    }
    if (showsPlaceholder(text, live, options)) {
      return "";
    }
    return live.input.trim();
  }
  const typed = typedComposerOf(text, options.composer);
  if (typed === undefined || typed.input.trim().length === 0 || showsPlaceholder(text, typed, options)) {
    return undefined;
  }
  return typed.input.trim();
}
