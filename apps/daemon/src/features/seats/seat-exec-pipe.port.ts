/*
 * The pipe a terminal seat's program starts through. The pipe is started on the seat's terminal in the program's place
 * and becomes the program (`seatd-pipe --exec`, packages/protocol/src/pipe-exec.ts), so the program keeps the pid, the
 * terminal and the session the seat was given, and the pipe keeps nothing.
 */

/** A command a terminal starts: its argv, whose first word is the program, and its whole environment. */
export interface TerminalCommand {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

export interface SeatExecPipe {
  /**
   * What starts `program` on a seat's terminal: the pipe, which becomes it, once the pipe this daemon would run takes
   * `--exec`; `program` itself while it does not, as an older one installed apart from this daemon.
   */
  launch(program: TerminalCommand): Promise<TerminalCommand>;
}
