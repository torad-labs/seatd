import { INPUT_UNAVAILABLE } from "./input-line.policy.ts";
import type { InputLine } from "./submit.types.ts";
import { squeezed } from "./turn-pieces.policy.ts";

/**
 * The input region shows the text's last rows and nothing else. An input box holds only so many rows,
 * and text longer than that is drawn scrolled to its end, where a paste leaves the cursor: Claude Code
 * 2.1.323 at 80 columns draws seven rows, so of a 620-character paste it shows the last seven and never
 * the start (measured November 13, 2026). 2.1.326 draws them without the prompt, under a top rule that
 * counts the rows above, which the profile's `scrolledRule` names (seen November 16, 2026).
 *
 * What is shown must stand in the text once, at its end. A paste the seat took only the start of shows
 * the end of that start, and where the text says the same thing again later, as lines alike do, those
 * rows are an end of the whole text too. Rows that stand earlier in the text as well cannot tell the
 * two apart, so they are no echo, and such a text stays unsent rather than counted sent when part of
 * it never arrived. The region must also show several rows: a box that scrolled past its text's start
 * is full, and one row that happens to end the text is not the paste seen.
 */
function showsTextEnd(line: InputLine, wanted: string): boolean {
  if (!line.includes("\n")) {
    return false;
  }
  const shown = squeezed(line);
  return shown.length > 0 && wanted.endsWith(shown) && wanted.indexOf(shown) === wanted.length - shown.length;
}

/**
 * The input region shows nothing but the marker the program draws in place of a long paste. A marker that counts the
 * paste's characters or lines must count this text's.
 */
function isPasteMarkerOf(
  line: InputLine,
  options: { readonly text: string; readonly echoPattern?: RegExp | undefined },
): boolean {
  const { echoPattern, text } = options;
  if (echoPattern === undefined) {
    return false;
  }
  echoPattern.lastIndex = 0;
  const marker = echoPattern.exec(line);
  if (marker === null) {
    return false;
  }
  const { chars, lines } = marker.groups ?? {};
  const pasted = text.replaceAll("\r\n", "\n");
  return (
    (chars === undefined || Number(chars) === Array.from(pasted).length) &&
    (lines === undefined || Number(lines) === pasted.split("\n").length)
  );
}

/**
 * The pasted text shows at the end of the input region: all of it, or its last rows alone when the region
 * holds fewer rows than the text takes. Whitespace is left out on both sides so line wraps still match.
 * `INPUT_UNAVAILABLE` never echoes any text or pattern.
 */
function hasEchoed(
  line: InputLine,
  options: { readonly text: string; readonly echoPattern?: RegExp | undefined },
): boolean {
  if (line === INPUT_UNAVAILABLE) {
    return false;
  }
  const wanted = squeezed(options.text);
  if (wanted.length === 0) {
    return false;
  }
  if (squeezed(line).endsWith(wanted) || showsTextEnd(line, wanted)) {
    return true;
  }
  return isPasteMarkerOf(line, options);
}

export { hasEchoed, isPasteMarkerOf };
