/**
 * What a seat's own transcript says of its model's output: when the transcript last grew, and whether the turn waits
 * on the model or on a tool at work. A fact about output, never a verdict: the transcript grows by whole records, so a
 * model that streams one long block shows nothing until the block is written.
 */
export interface TranscriptModelOutput {
  /** The transcript's modification time, epoch milliseconds. */
  readonly grewAt: number;
  /** `unknown` when the tail read cannot say: a record still being written, or a cut tail with no tool record. */
  readonly waitingOn: "model" | "tool" | "unknown";
  /** The tool uses the tail starts and does not end; undefined when `waitingOn` is unknown. */
  readonly openTools: number | undefined;
}
