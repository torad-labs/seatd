import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { versionOfBuild } from "../adapters/host-files/build-version.adapter.ts";
import {
  type BuildLayout,
  buildNames,
  type InstallRefusal,
  keepAsPrevious,
  namesIn,
  type OwnInstall,
  placeBuild,
  previousBuild,
  type Replaced,
  unpackBuild,
} from "../adapters/host-files/install-folder.adapter.ts";
import { latestReleaseUrl, releaseFile } from "../adapters/release-feed/release-feed.adapter.ts";
import type { Environment } from "../cli/cli-environment.types.ts";
import { type CliFailure, EXIT_CODE } from "../cli/exit-codes.policy.ts";
import {
  APPLET_NAMES,
  archiveOf,
  CHECKSUMS_FILE,
  checksumOf,
  libraryNameOf,
  MULTICALL_NAME,
  RELEASE_URL_VARIABLE,
  releaseBaseOf,
  releaseFileUrl,
  tagOfUrl,
} from "./release-assets.policy.ts";
import { parseReleaseVersion } from "./release-version.policy.ts";

/*
 * Bringing a release's build into an installed folder, or the kept one back, for `seatd upgrade`. Before anything is
 * replaced the archive must match the digest the release's sha256sums.txt gives it, and its build must run here and
 * name the version asked for; a build that fails either replaces nothing. The replacing itself is
 * install-folder.adapter.ts's.
 */

/** A refusal of `seatd upgrade`: exit 4, with its code, its reason and what to do next when there is something. */
function upgradeRefusal(
  code: string,
  input: { readonly reason: string; readonly hint?: string },
): CliFailure {
  return { exitCode: EXIT_CODE.refused, error: code, reason: input.reason, hint: input.hint };
}

function fromInstall(refused: InstallRefusal): CliFailure {
  return upgradeRefusal(refused.code, { reason: refused.reason });
}

/** The latest published version, from where `<base>/latest` redirects. */
async function latestVersion(env: Environment): Promise<Result<string, CliFailure>> {
  const page = await latestReleaseUrl(releaseBaseOf(env));
  if (!page.ok) {
    return err(
      upgradeRefusal("RELEASE_UNREACHABLE", {
        reason: page.error,
        hint: `${RELEASE_URL_VARIABLE} names another place to fetch releases from`,
      }),
    );
  }
  const version = parseReleaseVersion(tagOfUrl(page.value) ?? "");
  if (version === undefined) {
    return err(
      upgradeRefusal("RELEASE_UNREACHABLE", {
        reason: `the latest release's page ${page.value} names no release version`,
      }),
    );
  }
  return ok(version.text);
}

/** The archive `file` of `version`, once its bytes match the digest sha256sums.txt gives it. */
async function verifiedArchive(
  base: string,
  input: { readonly version: string; readonly file: string },
): Promise<Result<Uint8Array, CliFailure>> {
  const sumsUrl = releaseFileUrl(base, { version: input.version, file: CHECKSUMS_FILE });
  const sums = await releaseFile(sumsUrl, { isSmall: true });
  if (!sums.ok) {
    return err(upgradeRefusal("RELEASE_UNREACHABLE", { reason: sums.error }));
  }
  const expected = checksumOf(new TextDecoder().decode(sums.value), input.file);
  if (expected === undefined) {
    return err(
      upgradeRefusal("CHECKSUM_MISMATCH", {
        reason: `${sumsUrl} lists no ${input.file}; nothing was replaced`,
      }),
    );
  }
  const archive = await releaseFile(releaseFileUrl(base, input), { isSmall: false });
  if (!archive.ok) {
    return err(upgradeRefusal("RELEASE_UNREACHABLE", { reason: archive.error }));
  }
  const actual = new Bun.CryptoHasher("sha256").update(archive.value).digest("hex");
  if (actual !== expected) {
    return err(
      upgradeRefusal("CHECKSUM_MISMATCH", {
        reason: `${input.file} has sha256 ${actual}, but ${CHECKSUMS_FILE} gives ${expected}; nothing was replaced`,
      }),
    );
  }
  return ok(archive.value);
}

/** The build's layout for `platform`'s archive of `version`. */
function layoutOf(platform: string, version: string): BuildLayout {
  return {
    archiveFolder: archiveOf(version, platform).folder,
    executableName: MULTICALL_NAME,
    libraryName: libraryNameOf(platform),
    appletNames: APPLET_NAMES,
  };
}

/** Where a change works: the platform's archives, its private folder in the installed one, and the environment. */
interface ChangeSite {
  readonly platform: string;
  readonly staging: string;
  readonly env: Environment;
}

/** The version the build at `executable` names when run here, which must be `expected` when one is; else why not. */
async function provenBuild(
  executable: string,
  input: { readonly expected: string | undefined; readonly site: ChangeSite },
): Promise<Result<string, CliFailure>> {
  const named = await versionOfBuild(executable, { root: input.site.staging, env: input.site.env });
  if (!named.ok) {
    return err(upgradeRefusal("RELEASE_INVALID", { reason: `${named.error}; nothing was replaced` }));
  }
  if (input.expected !== undefined && named.value !== input.expected) {
    return err(
      upgradeRefusal("RELEASE_INVALID", {
        reason: `the archive of ${input.expected} holds seatd ${named.value}; nothing was replaced`,
      }),
    );
  }
  return ok(named.value);
}

/** Fetches, checks and installs `version` in the folder; what was replaced, or why nothing was. */
async function installRelease(
  install: OwnInstall,
  input: { readonly version: string; readonly site: ChangeSite },
): Promise<Result<readonly Replaced[], CliFailure>> {
  const { version, site } = input;
  const archive = await verifiedArchive(releaseBaseOf(site.env), {
    version,
    file: archiveOf(version, site.platform).file,
  });
  if (!archive.ok) {
    return archive;
  }
  const layout = layoutOf(site.platform, version);
  const next = await unpackBuild(site.staging, { archive: archive.value, layout });
  if (!next.ok) {
    return err(fromInstall(next.error));
  }
  const proven = await provenBuild(`${next.value}/${MULTICALL_NAME}`, { expected: version, site });
  if (!proven.ok) {
    return proven;
  }
  const kept = `${site.staging}/kept`;
  const placed = placeBuild({
    folder: install.folder,
    from: next.value,
    keep: kept,
    scratch: `${site.staging}/scratch`,
    names: buildNames(layout),
  });
  if (!placed.ok) {
    return err(fromInstall(placed.error));
  }
  keepAsPrevious({ folder: install.folder, kept, staging: site.staging });
  return placed;
}

/** Puts back the build the last change kept; the version restored and what was replaced, or why nothing was. */
async function restorePrevious(
  install: OwnInstall,
  site: ChangeSite,
): Promise<Result<{ readonly to: string; readonly replaced: readonly Replaced[] }, CliFailure>> {
  const previous = previousBuild(install.folder, MULTICALL_NAME);
  if (previous === undefined) {
    return err(
      upgradeRefusal("NO_PREVIOUS_BUILD", {
        reason: `${install.folder} keeps no replaced build to put back`,
      }),
    );
  }
  const proven = await provenBuild(`${previous}/${MULTICALL_NAME}`, { expected: undefined, site });
  if (!proven.ok) {
    return proven;
  }
  const kept = `${site.staging}/kept`;
  const placed = placeBuild({
    folder: install.folder,
    from: previous,
    keep: kept,
    scratch: `${site.staging}/scratch`,
    names: namesIn(previous, buildNames(layoutOf(site.platform, proven.value))),
  });
  if (!placed.ok) {
    return err(fromInstall(placed.error));
  }
  keepAsPrevious({ folder: install.folder, kept, staging: site.staging });
  return ok({ to: proven.value, replaced: placed.value });
}

export type { ChangeSite };
export { fromInstall, installRelease, latestVersion, restorePrevious, upgradeRefusal };
