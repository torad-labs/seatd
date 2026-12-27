/** How a child process is started: its command, the program first, and the whole environment it is given. */
export interface ChildLaunch {
  readonly command: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}
