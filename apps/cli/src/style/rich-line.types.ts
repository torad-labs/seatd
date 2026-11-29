/**
 * What a styled view is made of. A tone names what a piece of text is, never how it is drawn: the paint
 * decides that, and draws no tone at all where color is off.
 */
export type Tone =
  /** A heading or a panel's title. */
  | "heading"
  /** A name a person looks for: a seat's, a group's, a workspace's. */
  | "name"
  /** A label before its value. */
  | "label"
  /** A state that is well: running, working, confirmed, a check that passed. */
  | "good"
  /** A state that waits: waiting, queued, a check that was skipped. */
  | "warn"
  /** A state that is wrong: exited, dead, failed, a check that failed. */
  | "bad"
  /** Text that matters less: an idle seat, a source tag, a frame's lines. */
  | "dim"
  /** A value a person copies: an id, a path, a figure. */
  | "accent";

/** Text drawn in one tone. */
export interface TonedText {
  readonly text: string;
  readonly tone: Tone;
}

/** A piece of a line: plain text, or text in a tone. */
export type Piece = string | TonedText;

/** One line of a styled view, with no line break in any piece. */
export type Line = readonly Piece[];

/** A styled view: its lines, top to bottom. */
export type Block = readonly Line[];
