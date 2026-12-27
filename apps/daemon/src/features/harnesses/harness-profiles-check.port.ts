/*
 * What the daemon would make of its profiles file now, read again as a reload reads it but taken by nothing
 * (docs/harness-profiles.md section 3): `harnessProfilesCheck` answers it, so `seatd doctor` reports the daemon's own
 * verdict, with the daemon's environment and denylist, rather than one of its own.
 */

/**
 * A reload would take the file, adding these providers and warning of these keys; or it would keep the profiles.
 * `switches`, when given, are the pipe seats' model switches in force, each line naming where it came from.
 */
export type ProfilesCheck =
  | {
      readonly kind: "usable";
      readonly providers: readonly string[];
      readonly warnings: readonly string[];
      readonly switches?: readonly string[] | undefined;
    }
  | { readonly kind: "refused"; readonly reason: string };

export interface HarnessProfilesCheck {
  /** Where the profiles file is. */
  readonly path: string;
  /** Reads the file again and judges it as a reload would, changing nothing. */
  check(): Promise<ProfilesCheck>;
}
