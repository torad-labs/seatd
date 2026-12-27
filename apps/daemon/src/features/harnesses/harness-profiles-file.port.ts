/** What one read of the harness profiles file found. */
export type ProfilesFileRead =
  /** No file is there: the file configures no profile. */
  | { readonly kind: "absent" }
  | { readonly kind: "read"; readonly text: string }
  /** A file is there but could not be read, as a folder in its place or one this user may not read. */
  | { readonly kind: "unreadable"; readonly reason: string };

/**
 * The file in seatd's root that the configured harness profiles are read from, at start and at each
 * reload (docs/harness-profiles.md section 3). Reading it never throws: whatever goes wrong is a read
 * that says why.
 */
export interface HarnessProfilesFile {
  /** Where the file is, as a refusal names it. */
  readonly path: string;
  read(): Promise<ProfilesFileRead>;
}
