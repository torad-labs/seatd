/**
 * Random byte counts the daemon asks for: 4 for a scope suffix, 8 for an attach mint id, 16 for a
 * client token file's temporary name, 32 for a seat or host token (05-ports.md,
 * `pty/Lifecycle.kt:133-141`).
 */
export type TokenBytes = 4 | 8 | 16 | 32;

/** Randomness. Features never touch `crypto`; tests pass a seeded source. */
export interface IdSource {
  uuid(): string;
  /** `bytes` random bytes as lowercase hex, so twice as many characters. */
  token(bytes: TokenBytes): string;
}
