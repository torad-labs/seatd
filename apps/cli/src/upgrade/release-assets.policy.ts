import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";

/*
 * What a published release holds and how `seatd upgrade` finds it: the release's place, its archive for this host and
 * the checksums that vouch for it, laid out as .github/workflows/release.yml publishes them. The base is seatd.torad.ai
 * (scripts/downloads/worker.ts); SEATD_RELEASE_URL names another that serves the same paths, as GitHub's releases page
 * of torad-labs/seatd, a mirror or a test does.
 */

/** Where releases are published: `<base>/latest` redirects to `<base>/tag/v<version>`, files are under `download/`. */
const DEFAULT_RELEASE_URL = "https://seatd.torad.ai/releases";
const RELEASE_URL_VARIABLE: string = SEATD_VARIABLE.releaseUrl.current;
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

/** A loopback host, the one place a release may be fetched from over plain http: a test's own server. */
const LOOPBACK_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/u;

/** Whether `url` may be fetched from: https anywhere, plain http only to this machine. */
function isTrustedUrl(url: URL): boolean {
  return url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOST.test(url.hostname));
}

/**
 * The release's base, without a trailing slash, or why it is refused. Releases are fetched over https: the checksums
 * come from the same place as the archive, so a connection anyone between could rewrite would vouch for anything.
 * Plain http is let through only to this machine.
 */
function releaseBaseOf(env: Readonly<Record<string, string | undefined>>): Result<string, string> {
  const named = env[RELEASE_URL_VARIABLE];
  let base = DEFAULT_RELEASE_URL;
  if (named !== undefined && named !== "") {
    base = named;
  }
  let url: URL;
  try {
    url = new URL(base);
  } catch (error: unknown) {
    return err(`${RELEASE_URL_VARIABLE}=${base} is not a URL: ${String(error)}`);
  }
  if (isTrustedUrl(url)) {
    return ok(base.replace(TRAILING_SLASHES, ""));
  }
  return err(
    `${RELEASE_URL_VARIABLE}=${base} is not https; releases are fetched over https, or over plain http from this machine only`,
  );
}

/** The archive platform of a host, or undefined for one no release is built for. */
function releasePlatformOf(platform: string, arch: string): string | undefined {
  return RELEASE_PLATFORMS[`${platform}/${arch}`];
}

/**
 * The archive platform of the machine a build runs on. It is the build's own, but for an Intel build on a Mac with Apple
 * silicon: Rosetta 2 tells the program it is on an Intel Mac, and the machine's own archive is the arm64 one.
 */
function machinePlatformOf(build: {
  readonly platform: string;
  readonly arch: string;
  readonly isTranslated: boolean;
}): string | undefined {
  if (build.isTranslated) {
    return releasePlatformOf(build.platform, "arm64");
  }
  return releasePlatformOf(build.platform, build.arch);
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
  archiveOf,
  CHECKSUMS_FILE,
  checksumOf,
  isTrustedUrl,
  libraryNameOf,
  MULTICALL_NAME,
  machinePlatformOf,
  RELEASE_URL_VARIABLE,
  releaseBaseOf,
  releaseFileUrl,
  releasePlatformOf,
  tagOfUrl,
};
