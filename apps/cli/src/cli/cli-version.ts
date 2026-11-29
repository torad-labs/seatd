import manifest from "../../package.json" with { type: "json" };

/** The commit a release was built from, which scripts/build.ts gives `bun build --define`; absent from source. */
declare const SEATD_BUILD_COMMIT: string | undefined;

/** This build's version: the attach app's package version, which is what both bins are built from. */
export const CLI_VERSION: string = manifest.version;

/** The commit scripts/build.ts compiled this program from, or undefined when it runs from source. */
export function buildCommit(): string | undefined {
  if (typeof SEATD_BUILD_COMMIT === "string" && SEATD_BUILD_COMMIT !== "") {
    return SEATD_BUILD_COMMIT;
  }
  return undefined;
}
