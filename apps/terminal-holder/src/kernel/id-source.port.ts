/** Random byte counts the holder asks for: 16 for a token file's temporary name, 32 for the holder's token. */
export type TokenBytes = 16 | 32;

/** Randomness. Features and the server never touch `crypto`; tests pass a seeded source. */
export interface IdSource {
  uuid(): string;
  /** `bytes` random bytes as lowercase hex, so twice as many characters. */
  token(bytes: TokenBytes): string;
}
