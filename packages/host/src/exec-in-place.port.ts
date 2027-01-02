/*
 * Replacing this process with another program, as execve(2) does: the program keeps the pid, the process group, the
 * session, the controlling terminal and the working folder, and gets exactly the arguments and environment given. It
 * starts as a program a terminal starts: every signal at its default and none blocked, and only descriptors 0, 1 and
 * 2 open, whatever this process had. One adapter per platform (darwin/ and linux/), chosen by each app's composition.
 */

/** A program to become: its file, the argv it is told, its first word included, and its whole environment. */
export interface InPlaceProgram {
  readonly path: string;
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

/**
 * Becomes `program`, and so returns only when nothing was replaced: then with the system's name for why, such as
 * ENOENT, EACCES or ENOEXEC. This process is as it was, save that its signals are at their defaults.
 */
export type ExecInPlace = (program: InPlaceProgram) => string;
