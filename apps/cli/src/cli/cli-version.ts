import { type BuildIdentity, ownBuildIdentity, shortCommit } from "@seatd/protocol/build-identity";
import manifest from "../../package.json" with { type: "json" };

/** This build's version: the attach app's package version, which is what both bins are built from. */
export const CLI_VERSION: string = manifest.version;

/** Which build this program is: the one scripts/build.ts wrote in, or a run from source. */
export const CLI_BUILD: BuildIdentity = ownBuildIdentity(Bun.version);

/** The commit scripts/build.ts compiled this program from, as shown, or undefined from source or with no git. */
export function buildCommit(): string | undefined {
  if (CLI_BUILD.kind === "source" || CLI_BUILD.commit === null) {
    return undefined;
  }
  return shortCommit(CLI_BUILD.commit);
}
