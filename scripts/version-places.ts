// Every place a release's version is written, read and rewritten from one table, so a bump writes all of them and a
// check finds any that disagrees. The version is apps/cli/package.json's: the one `seatd version` reports, and the one
// a dependent identifies the build by. The release workflow checks the manifests and Cargo.toml against the tag; this
// table holds those and every other copy a release needs (CONTRIBUTING.md, "Versions and releases").
import {
  compareReleaseVersions,
  parseReleaseVersion,
} from "../apps/cli/src/upgrade/release-version.policy.ts";

/** One file that carries the version, and where in it: the pattern's `version` group is the version's text. */
interface VersionPlace {
  readonly path: string;
  readonly pattern: RegExp;
}

/** A workspace's entry in bun.lock, whose version must match its manifest for a frozen install to pass. */
function lockedWorkspace(folder: string): VersionPlace {
  const escaped = folder.replaceAll("/", "\\/");
  return {
    path: "bun.lock",
    pattern: new RegExp(
      `(?<=\\n    "${escaped}": \\{\\n      "name": "[^"]+",\\n      "version": ")(?<version>[^"]+)(?=")`,
      "u",
    ),
  };
}

const MANIFEST_VERSION = /(?<=^ {2}"version": ")(?<version>[^"]+)(?=",?$)/mu;

/** The version's source first: the rest must name what it names. */
const VERSION_PLACES: readonly VersionPlace[] = [
  { path: "apps/cli/package.json", pattern: MANIFEST_VERSION },
  { path: "apps/pipe/package.json", pattern: MANIFEST_VERSION },
  { path: "apps/web/package.json", pattern: MANIFEST_VERSION },
  { path: "apps/workflows/package.json", pattern: MANIFEST_VERSION },
  lockedWorkspace("apps/cli"),
  lockedWorkspace("apps/pipe"),
  lockedWorkspace("apps/web"),
  lockedWorkspace("apps/workflows"),
  {
    path: "packages/screen-engine/native/Cargo.toml",
    pattern: /(?<=^\[package\]\nname = "seatd_screen"\nversion = ")(?<version>[^"]+)(?="$)/mu,
  },
  {
    path: "packages/screen-engine/native/Cargo.lock",
    pattern: /(?<=^name = "seatd_screen"\nversion = ")(?<version>[^"]+)(?="$)/mu,
  },
  { path: "README.md", pattern: /(?<=\(version )(?<version>\d[^)]*)(?=\))/u },
  { path: "SECURITY.md", pattern: /(?<=\(current version )(?<version>\d[^)]*)(?=\))/u },
];

/** What one place says: its version, or why none could be read there. */
type PlaceReading =
  | { readonly place: VersionPlace; readonly version: string }
  | { readonly place: VersionPlace; readonly version: undefined; readonly why: string };

/** The one version `text` holds at `place`, or why it holds none or more than one. */
function readPlace(place: VersionPlace, text: string): PlaceReading {
  const all = new RegExp(place.pattern.source, `${place.pattern.flags}g`);
  const found = [...text.matchAll(all)].map((match) => match.groups?.version ?? "");
  if (found.length === 1 && found[0] !== undefined) {
    return { place, version: found[0] };
  }
  return { place, version: undefined, why: `found ${found.length} versions where one was expected` };
}

/** Each file the table names, read once, by its path. */
async function textsUnder(root: string): Promise<ReadonlyMap<string, string>> {
  const paths = [...new Set(VERSION_PLACES.map((place) => place.path))];
  const texts = await Promise.all(paths.map((path) => Bun.file(`${root}/${path}`).text()));
  return new Map(paths.map((path, index) => [path, texts[index] ?? ""]));
}

/** Every place's version under `root`, in the table's order. */
async function readVersions(root: string): Promise<readonly PlaceReading[]> {
  const texts = await textsUnder(root);
  return VERSION_PLACES.map((place) => readPlace(place, texts.get(place.path) ?? ""));
}

/** One line for each place that cannot be read or names another version than the source; none when all agree. */
function disagreements(readings: readonly PlaceReading[]): readonly string[] {
  const [source] = readings;
  if (source === undefined || source.version === undefined) {
    return [`${VERSION_PLACES[0]?.path}: the version's source names no version`];
  }
  return readings.flatMap((reading) => {
    if (reading.version === undefined) {
      return [`${reading.place.path}: ${reading.why}`];
    }
    if (reading.version !== source.version) {
      return [
        `${reading.place.path}: ${reading.version}, where ${source.place.path} names ${source.version}`,
      ];
    }
    return [];
  });
}

/**
 * Writes `version` into every place under `root`. It refuses, writing nothing, a version that is not one, a place it
 * cannot read, and a version that is not newer than the current one: a version names one build, so a published one
 * is never named again for other bytes.
 */
async function bumpVersion(root: string, version: string): Promise<readonly string[]> {
  const next = parseReleaseVersion(version);
  if (next === undefined || next.text !== version) {
    return [
      `${version} is not a release version: MAJOR.MINOR.PATCH, with an optional -pre-release, and no leading v`,
    ];
  }
  const readings = await readVersions(root);
  const unreadable = readings.flatMap((reading) => {
    if (reading.version === undefined) {
      return [`${reading.place.path}: ${reading.why}`];
    }
    return [];
  });
  if (unreadable.length > 0) {
    return unreadable;
  }
  const current = parseReleaseVersion(readings[0]?.version ?? "");
  if (current !== undefined && compareReleaseVersions(next, current) <= 0) {
    return [
      `${version} is not newer than the current version ${current.text}: a version names one build, so a fix is a new version`,
    ];
  }
  const texts = new Map(await textsUnder(root));
  for (const place of VERSION_PLACES) {
    texts.set(place.path, (texts.get(place.path) ?? "").replace(place.pattern, version));
  }
  await Promise.all([...texts].map(([path, text]) => Bun.write(`${root}/${path}`, text)));
  return [];
}

export type { PlaceReading, VersionPlace };
export { bumpVersion, disagreements, readVersions, VERSION_PLACES };
