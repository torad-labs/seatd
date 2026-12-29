/** How many random bytes an app asks for: 4 for a scope suffix, 8 for an attach mint id, 16 for a temporary name, 32 for a token. */
export type TokenBytes = 4 | 8 | 16 | 32;

/** Randomness. Features and the server never touch `crypto`; tests pass a seeded source. */
export interface IdSource {
  uuid(): string;
  /** `bytes` random bytes as lowercase hex, so twice as many characters. */
  token(bytes: TokenBytes): string;
}
