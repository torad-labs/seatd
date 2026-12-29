import type { Result } from "#kernel/result.ts";

/** A change to the inbox folder that did not happen. `path` is the file or folder it was about. */
export interface InboxFolderError {
  readonly path: string;
  readonly detail: string;
}

/**
 * The files of `<root>/inbox` (docs/harness-profiles.md): the folder, one socket per seat, and an alias link for a rename.
 * The socket's permissions are the authority. Failures come back as values; nothing here throws. No path-length
 * rule: seatd checks none for `seatd.sock` either (docs/agent-integration.md).
 */
export interface InboxFolder {
  /** The absolute folder the sockets live in. */
  readonly path: string;
  /** Makes the folder, and sets it to 0700 even when it already exists. */
  prepare(): Result<void, InboxFolderError>;
  /** The absolute path `<folder>/<name>.sock`. */
  socketPathOf(name: string): string;
  /** Sets a socket just bound to 0600. */
  seal(path: string): Result<void, InboxFolderError>;
  /** A relative symlink `<alias>.sock` to `<target>.sock`, replacing a link already there. */
  link(alias: string, target: string): Result<void, InboxFolderError>;
  /**
   * Unlinks `<name>.sock` when it is a socket or a symlink owned by this user. A missing one, and anything else,
   * is left as it is.
   */
  remove(name: string): Result<void, InboxFolderError>;
  /** The names of the `.sock` entries present, without the suffix. */
  entries(): Result<readonly string[], InboxFolderError>;
  /** Whether a listener accepts connections on an existing socket path. */
  isSocketAlive(path: string): Promise<boolean>;
  /** Removes an empty external short inbox directory when the daemon shuts down cleanly. */
  release?(): void;
}
