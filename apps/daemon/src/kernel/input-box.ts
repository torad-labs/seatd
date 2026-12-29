/**
 * How a harness draws the box its input is typed in, so the input line is read from inside the box
 * alone and not from the banner, notices and status rows around it (docs/harness-profiles.md). A
 * harness profile describes one, and submit reads a frame by it.
 */
export interface InputBox {
  /** The glyph the rows above and below the box are drawn with. */
  readonly ruleGlyph: string;
  /** Optional shape for borders that also contain a label or other decorations. */
  readonly rulePattern?: RegExp | undefined;
  /**
   * Optional shape of the top rule a harness draws over a box scrolled past its text's start, such as
   * one that counts the rows above. Such a box draws no prompt row: every row it shows takes the indent.
   */
  readonly scrolledRule?: RegExp | undefined;
  /**
   * Optional shape of the first row, after the prompt, of a box that keeps its prompt when it scrolls and counts the
   * rows above there (`> ↑ 16 more lines`). That row is no part of the text.
   */
  readonly scrolledRow?: RegExp | undefined;
  /**
   * What the whole frame shows while the keyboard is in another part of the program though the box is drawn, such as
   * a list beside it or a menu under it. No key is sent then.
   */
  readonly unfocused?: RegExp | undefined;
  /** What the box's first row starts with. One space or no-break space after it is part of it. */
  readonly prompt: string;
  /**
   * What the program draws in place of `prompt` while the box is in another mode, such as `!` for a shell command. The
   * box then reads with it, so it is never empty and a message waits: what is typed would not be a message.
   */
  readonly modePrompts?: readonly string[] | undefined;
  /** The most spaces the box's later rows are indented by, under the prompt. */
  readonly indent: number;
  /**
   * The shape of the text an empty box shows, which the harness draws dim. The shape alone does not
   * make it the placeholder, since typed text can take it too. Undefined: an empty box shows nothing.
   */
  readonly placeholder: RegExp | undefined;
  /** Next-prompt suggestions matching this shape count as empty only when every glyph is dim. */
  readonly suggestion?: RegExp | undefined;
  /** Pattern-only recognition supports terminals that omit dim styling. Defaults to dim. */
  readonly placeholderStyle?: "dim" | "pattern" | undefined;
  /**
   * Optional input rendering that acknowledges a collapsed or summarized paste. A `chars` or `lines` group must
   * match the pasted text's own count, so a marker of another paste is not taken for it.
   */
  readonly echoPattern?: RegExp | undefined;
  /** When the program folds a paste into a marker, and so when a message must go in as several pastes. */
  readonly pasteFold?: PasteFold | undefined;
  /**
   * What the program takes as a mode when it is the box's first character and then does not show, such as `!` for
   * Claude Code's shell mode. A message that starts with one is judged by the box showing its text without it.
   */
  readonly modePrefixes?: readonly string[] | undefined;
  /**
   * What, ending the box's text, makes Enter add a newline in place of submitting, such as Claude Code's `\`. A
   * message that ends with it cannot be entered, and is refused before anything is typed.
   */
  readonly continuationSuffix?: string | undefined;
  /**
   * What is pasted after every message, such as a space: a program that completes the word before the cursor takes
   * Enter for the completion when a message ends in one (`@file`), and one with a continuation suffix for a newline.
   */
  readonly pasteEnding?: string | undefined;
  /** How many rows the box shows before it scrolls, which follows the screen's height when the program says so. */
  readonly visibleRows?: VisibleRows | undefined;
}

/**
 * How many rows a program's input box shows before it scrolls to the text's end: `max(minRows, floor(screenRows /
 * screenDivisor) - reservedRows)`, as Claude Code sizes it in its fullscreen mode. A message is cut into pieces that
 * each fit in what the box shows, so each is seen whole.
 */
export interface VisibleRows {
  readonly minRows: number;
  readonly screenDivisor: number;
  /** The rows of the screen the program keeps for its footer and the rules around the box. */
  readonly reservedRows: number;
}

/**
 * The rule a program folds a paste by, so a message typed as words is cut into pieces the program does not fold: a
 * paste folds into a marker such as `[Pasted text #1]` when its length in UTF-16 units is over `maxChars`, or its
 * newlines are over `min(maxNewlines, rows - reservedRows)`.
 */
export interface PasteFold {
  readonly maxChars: number;
  readonly maxNewlines: number;
  /** The rows of the screen the program keeps for its own use, taken off the screen's rows for the newline limit. */
  readonly reservedRows: number;
  /** How long seatd waits after a piece it cannot see (whitespace only), longer than the program's paste-join window. */
  readonly settleMs: number;
}

/**
 * Where a harness that draws no input box shows its composer, read from its screen-state rules, so
 * submit reads only what is typed there and not the transcript and status rows around it. A harness
 * profile's `screenState` describes it, and submit reads a frame by it.
 */
export interface InputComposer {
  /**
   * The rules' patterns, compiled with the `d` and `g` flags as screen-state rules are. Those with a
   * named `input` capture mark the composer, and the lowest match on the frame is the live one.
   */
  readonly patterns: readonly RegExp[];
  /**
   * Where the composer stands once typed text makes the harness hide a footer the patterns need, compiled with the
   * `d` and `g` flags, its `input` capture the text. It counts only where no pattern finds the composer and its match
   * ends the frame, so scrollback and menus above the composer never take its place, and it never reads empty.
   */
  readonly typedComposer?: RegExp | undefined;
  /** The shape of the text an empty composer shows, which the harness draws dim. */
  readonly placeholder: RegExp;
}

/**
 * What seatd reads as a seat's input: the box its harness profile names, the composer its screen-state rules mark,
 * or, for a program with neither, its whole screen.
 */
export type InputKind = "box" | "composer" | "screen";

/**
 * The text without whitespace. A program wraps a long line where it likes, drops the space it wraps at, shows a tab
 * as spaces and joins messages it moves back by newlines, so the box is searched for text by its words alone.
 */
export function squeezed(text: string): string {
  return text.replaceAll(/\s+/gu, "");
}
