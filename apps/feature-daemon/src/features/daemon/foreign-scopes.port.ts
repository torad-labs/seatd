/**
 * Seat scopes a previous daemon left running. They count toward capacity and are never adopted
 * (`pty/Lifecycle.kt:1044-1071`).
 */
export interface ForeignScopes {
  /** Lists them, so admission counts them. Resolves once the list is known. */
  scan(): Promise<void>;
}
