import type { Line } from "../style/rich-line.types.ts";

/** The process's environment variables, by name. A variable that is not set is absent or undefined. */
export type Environment = Readonly<Record<string, string | undefined>>;

/** What the process knows of one stream: whether it is a terminal, and its width when it is. */
export interface StreamFacts {
  readonly isTty: boolean;
  readonly columns: number | undefined;
}

/** Where a command's words go. A line is printed whole, with its newline. */
export interface Output {
  /** The result: what a person reads, or the one JSON line a script parses. */
  out(line: string): void;
  /** Refusals, usage and anything else that is not the result. */
  err(line: string): void;
  /**
   * A result line written now and waited for, for a command that prints for as long as it runs. It settles
   * once the line has been handed to standard output, and answers `closed` when nobody reads standard output
   * any more. Where a sink leaves it out, such a command prints with `out` and never learns its reader left.
   */
  writeOut?(line: string): Promise<OutWrite>;
  /**
   * A styled line for standard output, painted as that stream is drawn: colored on a terminal, plain in a
   * pipe, cut to the width it has. A sink that leaves it out prints the line's plain text with `out`.
   */
  outLine?(line: Line): void;
  /** A styled line for standard output, painted as `outLine` paints it, written now and waited for as `writeOut`. */
  writeOutLine?(line: Line): Promise<OutWrite>;
  /** A styled line for standard error, painted as that stream is drawn. */
  errLine?(line: Line): void;
  /**
   * Text written to standard error as it is, with no line break added and nothing escaped, settled once it is
   * written: what a spinner draws over its own line. Only `seatd`'s own glyphs and figures go through it.
   */
  drawErr?(text: string): Promise<void>;
}

/** How a waited-for line ended: handed over, or refused because the reader of standard output has gone. */
export type OutWrite = "written" | "closed";

/**
 * Everything a command takes from the process it runs in. Handing it in keeps the dispatcher
 * free of globals, so a test can run a whole command line against a folder it made.
 */
export interface CliEnvironment {
  readonly env: Environment;
  /** The folder relative paths are resolved against. */
  readonly cwd: string;
  /** True when standard input is a terminal, where reading to the end would wait for a person. */
  readonly isStdinTty: boolean;
  readonly output: Output;
  /** Whether standard output and standard error are terminals, and how wide. Absent, neither is one. */
  readonly streams?: { readonly out: StreamFacts; readonly err: StreamFacts };
  /** Standard input read to its end. */
  readStdin(): Promise<string>;
  /** A text file read whole, as `seatd done --result-file` reads one. Absent, no file can be read. */
  readTextFile?(path: string): Promise<string>;
}
