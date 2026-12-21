/**
 * What a seat's own transcript says of its model's output: when its silence began, and whether the turn waits on the
 * model or on a tool at work. A fact about output, never a verdict. The silence begins at the newest record that moves
 * it, by the record's own time: the model's output, the turn's opening or a tool's end. A record of the program's own,
 * such as a retried request to the model's API or the error that ends one, never moves it, so a seat retrying for an
 * hour is silent for an hour. The transcript grows by whole records, so a model that streams one long block shows
 * nothing until the block is written; a watcher's false `silent` there costs it one look.
 */
export interface TranscriptModelOutput {
  /**
   * When the silence began, epoch milliseconds. When no record in a tail cut from a longer file moves it, this is the
   * tail's oldest record: the silence is at least this long, and a bound is better than nothing.
   */
  readonly since: number;
  /** `unknown` when a tail cut from a longer file holds no tool record, so a tool started before it may be open. */
  readonly waitingOn: "model" | "tool" | "unknown";
  /** The tool uses the tail starts and does not end; undefined when `waitingOn` is unknown. */
  readonly openTools: number | undefined;
}
