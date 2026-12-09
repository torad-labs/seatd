/*
 * What a published release holds and how `seatd upgrade` finds it: the release's place, its archive for this host and
 * the checksums that vouch for it, laid out as .github/workflows/release.yml publishes them, and what of an archive is
 * installed. The base is GitHub's releases page of torad-labs/seatd; SEATD_RELEASE_URL names another that serves the
 * same paths, as a mirror or a test does.
 */

/** Where releases are published: `<base>/latest` redirects to `<base>/tag/v<version>`, files are under `download/`. */
const DEFAULT_RELEASE_URL = "https://github.com/torad-labs/seatd/releases";
const RELEASE_URL_VARIABLE = "SEATD_RELEASE_URL";
const CHECKSUMS_FILE = "sha256sums.txt";
const SHA256_LINE = /^(?<digest>[0-9a-f]{64}) [ *](?<name>.+)$/u;
const TRAILING_SLASHES = /\/+$/u;
const TAG_PATH = /\/tag\/(?<tag>[^/?#]+)\/?(?:[?#].*)?$/u;

/** The archive platforms a release carries, by the runtime's platform and architecture names. */
const RELEASE_PLATFORMS: Readonly<Record<string, string>> = {
  "linux/x64": "linux-x86_64",
  "linux/arm64": "linux-aarch64",
  "darwin/arm64": "darwin-arm64",
  "darwin/x64": "darwin-x86_64",
};

/** The multi-call executable every applet links to, as the archive and every install lay it out. */
const MULTICALL_NAME = "seatd";

/** The applets: each a relative link to `seatd` in the archive, so one Bun runtime serves them all. */
const APPLET_NAMES: readonly string[] = [
  "seat",
  "seatd-daemon",
  "seatd-holder",
  "seatd-pipe",
  "seatd-attach",
  "seatd-send",
  "seatd-web",
];

/** The release's base, without a trailing slash. */
function releaseBaseOf(env: Readonly<Record<string, string | undefined>>): string {
  const named = env[RELEASE_URL_VARIABLE];
  let base = DEFAULT_RELEASE_URL;
  if (named !== undefined && named !== "") {
    base = named;
  }
  return base.replace(TRAILING_SLASHES, "");
}

/** The archive platform of a host, or undefined for one no release is built for. */
function releasePlatformOf(platform: string, arch: string): string | undefined {
  return RELEASE_PLATFORMS[`${platform}/${arch}`];
}

/** The archive of `version` for `platform`, and the one folder inside it that holds the build. */
function archiveOf(version: string, platform: string): { readonly file: string; readonly folder: string } {
  const folder = `${MULTICALL_NAME}-${version}-${platform}`;
  return { file: `${folder}.tar.gz`, folder };
}

/** The screen library's file name in a release for `platform`. */
function libraryNameOf(platform: string): "libseatd_screen.dylib" | "libseatd_screen.so" {
  if (platform.startsWith("darwin-")) {
    return "libseatd_screen.dylib";
  }
  return "libseatd_screen.so";
}

/** The URL of a file published with `version`. */
function releaseFileUrl(base: string, input: { readonly version: string; readonly file: string }): string {
  return `${base}/download/v${input.version}/${input.file}`;
}

/** The digest `sums`, a sha256sums.txt, gives `file`, or undefined when it lists no such file. */
function checksumOf(sums: string, file: string): string | undefined {
  for (const line of sums.split("\n")) {
    const match = SHA256_LINE.exec(line.trimEnd())?.groups;
    if (match?.name === file) {
      return match.digest;
    }
  }
  return undefined;
}

/** The tag a releases page URL names, as `<base>/latest` redirects to it; undefined when it names none. */
function tagOfUrl(url: string): string | undefined {
  return TAG_PATH.exec(url)?.groups?.tag;
}

export {
  APPLET_NAMES,
  archiveOf,
  CHECKSUMS_FILE,
  checksumOf,
  libraryNameOf,
  MULTICALL_NAME,
  RELEASE_URL_VARIABLE,
  releaseBaseOf,
  releaseFileUrl,
  releasePlatformOf,
  tagOfUrl,
};
