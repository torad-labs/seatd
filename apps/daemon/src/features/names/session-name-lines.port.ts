/**
 * The files a harness keeps its sessions' names in, read as they grow (docs/architecture.md section 2): a Claude
 * Code session's transcript, Codex's session index. Each is JSON lines a harness only appends to.
 */
export interface SessionNameLines {
  /**
   * The whole lines `path` gained since the last read of it, oldest first. The first read of a file takes at most its
   * last `firstBytes`, a file that shrank is read again from its start, and a line still being written waits for its
   * newline. Undefined when the file is not there or cannot be read.
   */
  newLines(path: string, options: { readonly firstBytes: number }): readonly string[] | undefined;
  /**
   * Whether the reads of `path` began at its start, so the lines they gave are every line it held: false once a first
   * read took only its last stretch, true for a file never read.
   */
  isReadFromStart(path: string): boolean;
  /**
   * Every whole line of the file that holds `needle`, read through to its end without following it; an empty list
   * for a file not there, as a session not begun yet, and undefined for one that cannot be read.
   */
  linesHolding(path: string, needle: string): readonly string[] | undefined;
  /** Appends `line` and a newline to the file, as the harness appends its own; false when it cannot be written. */
  append(path: string, line: string): boolean;
}
