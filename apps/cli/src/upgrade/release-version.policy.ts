/*
 * A release's version: semantic versioning's MAJOR.MINOR.PATCH with an optional pre-release, as the release workflow's
 * tag check spells it (.github/workflows/release.yml). One version names one build, so ordering two of them is how
 * `seatd upgrade` tells newer from older and how scripts/bump-version.ts refuses to name a build twice.
 */

const RELEASE_VERSION =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;

/** A version spelled as a release's is, without the leading `v` of its tag. */
interface ReleaseVersion {
  readonly text: string;
}

/** The version `text` names, with or without a leading `v` as a tag carries it; undefined when it names none. */
function parseReleaseVersion(text: string): ReleaseVersion | undefined {
  let bare = text;
  if (bare.startsWith("v")) {
    bare = bare.slice(1);
  }
  if (!RELEASE_VERSION.test(bare)) {
    return undefined;
  }
  return { text: bare };
}

/** Below zero when `left` comes before `right`, zero when they name one version, above zero after. */
function compareReleaseVersions(left: ReleaseVersion, right: ReleaseVersion): number {
  return Bun.semver.order(left.text, right.text);
}

export type { ReleaseVersion };
export { compareReleaseVersions, parseReleaseVersion };
