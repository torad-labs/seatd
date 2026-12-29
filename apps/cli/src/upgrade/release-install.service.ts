import { DATABASE_SCHEMA } from "@seatd/protocol/database-schema";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { completeSwap, prepareSwap } from "../adapters/host-files/build-swap.adapter.ts";
import { type BuildFacts, buildFacts } from "../adapters/host-files/build-version.adapter.ts";
import type { DiskFlush } from "../adapters/host-files/durable-files.adapter.ts";
import {
  type InstallRefusal,
  type OwnInstall,
  previousBuild,
  recordedSchema,
} from "../adapters/host-files/install-folder.adapter.ts";
import { type ReadyBuild, readyKept, unpackRelease } from "../adapters/host-files/release-unpack.adapter.ts";
import { latestReleaseUrl, releaseFile } from "../adapters/release-feed/release-feed.adapter.ts";
import type { Environment } from "../cli/cli-environment.types.ts";
import { type CliFailure, EXIT_CODE } from "../cli/exit-codes.policy.ts";
import { type DatabaseNow, type DatabaseRefusal, databaseRefusal } from "./database-guard.policy.ts";
import {
  archiveOf,
  CHECKSUMS_FILE,
  checksumOf,
  MULTICALL_NAME,
  RELEASE_URL_VARIABLE,
  releaseBaseOf,
  releaseFileUrl,
  tagOfUrl,
} from "./release-assets.policy.ts";
import { parseReleaseVersion } from "./release-version.policy.ts";
import type { Placed } from "./swap-journal.policy.ts";

/*
 * Bringing a release's build into an installed folder, or the kept one back, for `seatd upgrade`. Before anything is
 * replaced, the archive must match the digest the release's sha256sums.txt gives it; the build, in its own folder,
 * must run here, name the version asked for and load the screen library beside it; and the database, read again just
 * before the swap, must be one its daemon can open. A build that fails any of these replaces nothing. The replacing is
 * build-swap.adapter.ts's. The build in place is the one running this command, so the schema it opens is this one's.
 */

/** A refusal of `seatd upgrade`: exit 4, with its code, its reason and what to do next when there is something. */
function upgradeRefusal(
  code: string,
  input: { readonly reason: string; readonly hint?: string | undefined },
): CliFailure {
  return { exitCode: EXIT_CODE.refused, error: code, reason: input.reason, hint: input.hint };
}

function fromInstall(refused: InstallRefusal | DatabaseRefusal): CliFailure {
  return upgradeRefusal(refused.code, { reason: refused.reason, hint: refused.hint });
}

/** The releases' base, or the refusal of a base that is not https. */
function baseOf(env: Environment): Result<string, CliFailure> {
  const base = releaseBaseOf(env);
  if (!base.ok) {
    return err(upgradeRefusal("RELEASE_URL_REFUSED", { reason: base.error }));
  }
  return base;
}

/** The latest published version, from where `<base>/latest` redirects. */
async function latestVersion(env: Environment): Promise<Result<string, CliFailure>> {
  const base = baseOf(env);
  if (!base.ok) {
    return base;
  }
  const page = await latestReleaseUrl(base.value);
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
    return err(upgradeRefusal("RELEASE_UNREACHABLE", { reason: `${archive.error}; nothing was replaced` }));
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

/**
 * Where a change works: the platform's archives, its private folder, the environment, how its writes reach the disk,
 * and the database it guards, read when asked.
 */
interface ChangeSite {
  readonly platform: string;
  readonly staging: string;
  readonly env: Environment;
  readonly disk: DiskFlush | undefined;
  readonly shouldAbandonLegacyWorkflows?: boolean;
  database(stage?: "final"): Promise<DatabaseNow>;
}

/**
 * What the ready build says of itself, run from its own folder, which must name `expected` when one is asked for and
 * load the library beside it. A kept build that predates saying so ran here before, so its silence is let through.
 */
async function trialOf(
  ready: ReadyBuild,
  input: { readonly expected: string | undefined; readonly site: ChangeSite },
): Promise<Result<BuildFacts, CliFailure>> {
  const facts = await buildFacts(`${ready.folder}/${MULTICALL_NAME}`, {
    root: input.site.staging,
    env: input.site.env,
  });
  if (!facts.ok) {
    return err(upgradeRefusal("RELEASE_INVALID", { reason: `${facts.error}; nothing was replaced` }));
  }
  const { version, screenLibrary } = facts.value;
  if (input.expected !== undefined && version !== input.expected) {
    return err(
      upgradeRefusal("RELEASE_INVALID", {
        reason: `the archive of ${input.expected} holds seatd ${version}; nothing was replaced`,
      }),
    );
  }
  if (screenLibrary?.isLoaded === false) {
    return err(
      upgradeRefusal("RELEASE_INVALID", {
        reason: `${screenLibrary.reason ?? "its screen library does not load"}; nothing was replaced`,
      }),
    );
  }
  if (screenLibrary === undefined && input.expected !== undefined) {
    return err(
      upgradeRefusal("RELEASE_INVALID", {
        reason: `seatd ${version} cannot say whether its screen library loads here, as it predates seatd upgrade; nothing was replaced`,
        hint: "install that release by hand, as docs/deployment.md describes",
      }),
    );
  }
  return ok(facts.value);
}

/** Why the build may not be put in place over the database as it was read, or undefined when it may. */
function refusalOver(
  database: DatabaseNow,
  build: {
    readonly version: string;
    readonly schema: number | undefined;
    /** The schema the build in place opens. */
    readonly inPlace: number | undefined;
    readonly shouldAbandonLegacyWorkflows: boolean;
  },
): DatabaseRefusal | undefined {
  return databaseRefusal({
    ...build,
    database: database.state,
    path: database.path,
    ...(database.writer !== undefined && { writer: database.writer }),
    ...(database.activeWorkflows !== undefined && { activeWorkflows: database.activeWorkflows }),
  });
}

/** Puts `ready` in place once the database, read now, allows it; what was placed, or why nothing was replaced. */
async function placeReady(
  install: OwnInstall,
  input: {
    readonly ready: ReadyBuild;
    readonly facts: BuildFacts;
    readonly recorded: number | undefined;
    readonly action: "upgraded" | "rolledBack";
    readonly from: string;
    readonly site: ChangeSite;
  },
): Promise<Result<Placed, CliFailure>> {
  const { site, facts } = input;
  const toOpens = facts.schema ?? input.recorded;
  const refused = refusalOver(await site.database(), {
    version: facts.version,
    schema: toOpens,
    inPlace: DATABASE_SCHEMA,
    shouldAbandonLegacyWorkflows: site.shouldAbandonLegacyWorkflows === true,
  });
  if (refused !== undefined) {
    return err(
      upgradeRefusal(refused.code, { ...refused, reason: `${refused.reason}; nothing was replaced` }),
    );
  }
  const swap = prepareSwap({
    folder: install.folder,
    staging: site.staging,
    ready: input.ready,
    action: input.action,
    from: input.from,
    to: facts.version,
    fromOpens: DATABASE_SCHEMA,
    toOpens,
    keptOpens: DATABASE_SCHEMA,
    disk: site.disk,
  });
  if (!swap.ok) {
    return err(fromInstall(swap.error));
  }
  const placed = await completeSwap(swap.value, site.database);
  if (!placed.ok) {
    return err(fromInstall(placed.error));
  }
  return ok({ to: facts.version, platform: facts.platform, opens: toOpens, replaced: placed.value });
}

/** Fetches, checks and installs `version` in the folder; what was replaced, or why nothing was. */
async function installRelease(
  install: OwnInstall,
  input: { readonly version: string; readonly from: string; readonly site: ChangeSite },
): Promise<Result<Placed, CliFailure>> {
  const { version, site } = input;
  const base = baseOf(site.env);
  if (!base.ok) {
    return base;
  }
  const archive = archiveOf(version, site.platform);
  const bytes = await verifiedArchive(base.value, { version, file: archive.file });
  if (!bytes.ok) {
    return bytes;
  }
  const ready = await unpackRelease(site.staging, { archive: bytes.value, archiveFolder: archive.folder });
  if (!ready.ok) {
    return err(fromInstall(ready.error));
  }
  const facts = await trialOf(ready.value, { expected: version, site });
  if (!facts.ok) {
    return facts;
  }
  return await placeReady(install, {
    ready: ready.value,
    facts: facts.value,
    recorded: undefined,
    action: "upgraded",
    from: input.from,
    site,
  });
}

/** Puts back the build the last change kept, or says why nothing was replaced. */
async function restorePrevious(
  install: OwnInstall,
  input: { readonly from: string; readonly site: ChangeSite },
): Promise<Result<Placed, CliFailure>> {
  const { site } = input;
  const previous = previousBuild(install.folder);
  if (previous === undefined) {
    return err(
      upgradeRefusal("NO_PREVIOUS_BUILD", {
        reason: `${install.folder} keeps no replaced build to put back`,
      }),
    );
  }
  const ready = readyKept(site.staging, previous);
  if (!ready.ok) {
    return err(fromInstall(ready.error));
  }
  const facts = await trialOf(ready.value, { expected: undefined, site });
  if (!facts.ok) {
    return facts;
  }
  return await placeReady(install, {
    ready: ready.value,
    facts: facts.value,
    recorded: await recordedSchema(previous),
    action: "rolledBack",
    from: input.from,
    site,
  });
}

/** The command that puts the build just replaced back over the database as it is now, or why it would be refused. */
async function rollbackAdvice(
  replaced: {
    readonly version: string;
    readonly folder: string;
    /** The schema the build now in place opens. */
    readonly inPlace: number | undefined;
  },
  database: DatabaseNow,
): Promise<string> {
  const refused = refusalOver(database, {
    version: replaced.version,
    schema: await recordedSchema(replaced.folder),
    inPlace: replaced.inPlace,
    shouldAbandonLegacyWorkflows: true,
  });
  if (refused !== undefined) {
    return `a rollback would be refused now: ${refused.reason}`;
  }
  let command = "seatd upgrade --rollback";
  if (database.activeWorkflows !== undefined) {
    command = `${command} --abandon-legacy-workflows`;
  }
  return `${command} puts the replaced build back`;
}

export type { ChangeSite };
export { fromInstall, installRelease, latestVersion, restorePrevious, rollbackAdvice, upgradeRefusal };
