/*
 * A release's version: semantic versioning's MAJOR.MINOR.PATCH with an optional pre-release, as the release workflow's
 * tag check spells it (.github/workflows/release.yml). One version names one build, so ordering two of them is how
 * `seatd upgrade` tells newer from older and how scripts/bump-version.ts refuses to name a build twice.
 */

const RELEASE_VERSION =
  /^(?<major>0|[1-9]\d*)\.(?<minor>0|[1-9]\d*)\.(?<patch>0|[1-9]\d*)(?:-(?<pre>[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/u;
const NUMERIC_IDENTIFIER = /^\d+$/u;

/** A version's parts, in the order semantic versioning compares them. */
interface ReleaseVersion {
  readonly text: string;
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  /** The pre-release's dot-separated identifiers; none for a release. */
  readonly prerelease: readonly string[];
}

/** The version `text` names, with or without a leading `v` as a tag carries it; undefined when it names none. */
function parseReleaseVersion(text: string): ReleaseVersion | undefined {
  let bare = text;
  if (bare.startsWith("v")) {
    bare = bare.slice(1);
  }
  const parts = RELEASE_VERSION.exec(bare)?.groups;
  if (parts === undefined) {
    return undefined;
  }
  return {
    text: bare,
    major: Number(parts.major),
    minor: Number(parts.minor),
    patch: Number(parts.patch),
    prerelease: parts.pre?.split(".") ?? [],
  };
}

/** One pre-release identifier against another: numbers by value and below words, words by their characters. */
function compareIdentifiers(left: string, right: string): number {
  const isLeftNumber = NUMERIC_IDENTIFIER.test(left);
  const isRightNumber = NUMERIC_IDENTIFIER.test(right);
  if (isLeftNumber && isRightNumber) {
    return Math.sign(Number(left) - Number(right));
  }
  if (isLeftNumber !== isRightNumber) {
    return Math.sign(Number(isRightNumber) - Number(isLeftNumber));
  }
  return Math.sign(Number(left > right) - Number(left < right));
}

/** Below zero when `left` comes before `right`, zero when they name one version, above zero after. */
function compareReleaseVersions(left: ReleaseVersion, right: ReleaseVersion): number {
  const core = [left.major - right.major, left.minor - right.minor, left.patch - right.patch].find(
    (difference) => difference !== 0,
  );
  if (core !== undefined) {
    return Math.sign(core);
  }
  // A pre-release comes before the release it leads to.
  if (left.prerelease.length === 0 || right.prerelease.length === 0) {
    return Math.sign(right.prerelease.length - left.prerelease.length);
  }
  for (let index = 0; index < Math.min(left.prerelease.length, right.prerelease.length); index += 1) {
    const order = compareIdentifiers(left.prerelease[index] ?? "", right.prerelease[index] ?? "");
    if (order !== 0) {
      return order;
    }
  }
  return Math.sign(left.prerelease.length - right.prerelease.length);
}

export type { ReleaseVersion };
export { compareReleaseVersions, parseReleaseVersion };
