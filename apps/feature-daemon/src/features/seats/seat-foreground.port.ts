/** The process group in the foreground of a seat's terminal, by its leader's pid and command name. */
export interface SeatForegroundProcess {
  readonly pid: number;
  readonly command: string;
}

/**
 * Which program holds a seat's terminal now, as tmux's `pane_current_command` says: the foreground process group
 * of the terminal the seat's process controls, read from the kernel. Undefined when the process is gone, has no
 * terminal, or the kernel would not say.
 */
export interface SeatForeground {
  foregroundOf(pid: number): Promise<SeatForegroundProcess | undefined>;
}
