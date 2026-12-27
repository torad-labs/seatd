import type { PipeModelSwitch } from "@seatd/pipe-plan/model-switch";
import type { HarnessProfile } from "#features/harnesses/harness.types.ts";
import type { HarnessCatalog } from "#features/harnesses/harness-catalog.policy.ts";
import type { HarnessProfilesCheck, ProfilesCheck } from "#features/harnesses/harness-profiles-check.port.ts";
import type { HarnessProfilesFile } from "#features/harnesses/harness-profiles-file.port.ts";
import type { ProviderTrustSettings } from "#features/seats/provider-trust.policy.ts";
import type { Logger } from "#kernel/logger.port.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import { type FileProfiles, fileProfilesOver } from "./harness-profile-config.ts";

/*
 * The harness profiles while the daemon runs (docs/harness-profiles.md section 3): the built-in ones and
 * the ones `SEATD_HARNESS_PROFILES` set at start, which never change, then the profiles file's, which a
 * reload reads again. Every consumer holds the live catalog, so a reload reaches the next declare, start
 * and launch without a restart, and ends no seat.
 */

type LaunchIdentity = Parameters<HarnessCatalog["profileOfLaunch"]>[0];

/** One read of the file, and the catalog it gives over the fixed one, or why it gives none, naming the file. */
async function loadFrom(
  fixed: HarnessCatalog,
  file: HarnessProfilesFile,
  envDenylist: readonly string[] | undefined,
): Promise<Result<FileProfiles, string>> {
  try {
    const read = await file.read();
    switch (read.kind) {
      case "absent":
        return ok({ catalog: fixed, providers: [], switchOverrides: new Map() });
      case "unreadable":
        return err(`${file.path} could not be read: ${read.reason}`);
      case "read": {
        const loaded = fileProfilesOver(fixed, read.text, { envDenylist });
        if (!loaded.ok) {
          return err(`${file.path} ${loaded.error}`);
        }
        return loaded;
      }
      default: {
        const unreachable: never = read;
        return err(`${file.path} gave an unknown read: ${JSON.stringify(unreachable)}`);
      }
    }
  } catch (loadError) {
    return err(`${file.path} could not be loaded: ${String(loadError)}`);
  }
}

/** A catalog that answers every read from whichever catalog `current` gives at that moment. */
function liveCatalogOf(current: () => HarnessCatalog): HarnessCatalog {
  return {
    get profiles(): readonly HarnessProfile[] {
      return current().profiles;
    },
    profileOf: (provider: string): HarnessProfile | undefined => current().profileOf(provider),
    profileOfLaunch: (launch: LaunchIdentity): HarnessProfile | undefined =>
      current().profileOfLaunch(launch),
    get allowlist(): readonly string[] {
      return current().allowlist;
    },
    get localHarnessBasename(): string | undefined {
      return current().localHarnessBasename;
    },
    get endpointProviders(): readonly string[] {
      return current().endpointProviders;
    },
  };
}

/**
 * The trust settings over the live catalog. A configured profile is always found by a bare name, so only
 * the allowlist moves with a reload: the local harness's name, which the config checked
 * `SEATD_LOCAL_HARNESS_BIN` against, is a built-in profile's.
 */
function liveTrustSettingsOf(fixed: ProviderTrustSettings, catalog: HarnessCatalog): ProviderTrustSettings {
  return {
    ...fixed,
    get allowlist(): readonly string[] {
      return catalog.allowlist;
    },
  };
}

/** The unknown keys a catalog's profiles carry, each named with its profile, which the daemon warns of and ignores. */
function warningsIn(catalog: HarnessCatalog): readonly string[] {
  return catalog.profiles.flatMap((profile) =>
    (profile.warnings ?? []).map((warning) => `${profile.provider}: ${warning}`),
  );
}

/** What one reload came to: the file's profiles now in use, or the reason the catalog was kept. */
function logProfileWarnings(catalog: HarnessCatalog, logger: Logger): void {
  for (const profile of catalog.profiles) {
    for (const warning of profile.warnings ?? []) {
      logger.warn(warning, { provider: profile.provider });
    }
  }
}

export type ProfilesReload =
  | { readonly kind: "reloaded"; readonly providers: readonly string[] }
  | { readonly kind: "kept"; readonly reason: string };

/** The harness profiles as the daemon's consumers hold them, and the reload that changes them. */
export interface LiveHarnesses extends HarnessProfilesCheck {
  /** Where the profiles file is. */
  readonly path: string;
  /** The catalog as it stands: each read answers from the last good load. */
  readonly catalog: HarnessCatalog;
  /** The trust settings, whose allowlist is the catalog's as it stands. */
  readonly trustSettings: ProviderTrustSettings;
  /** The providers the profiles file added at the last good load, in its order. */
  fileProviders(): readonly string[];
  /** The `pipeModelSwitches` the profiles file itself set for `provider` at the last good load; undefined: none. */
  fileSwitchesOf(provider: string): readonly PipeModelSwitch[] | undefined;
  /**
   * Reads the file again. A good read replaces the file's profiles; a file removed takes them out. A read
   * that fails, or a file the daemon cannot use, keeps the catalog as it was and says why. Reloads run one
   * after another, and none rejects.
   */
  reload(): Promise<ProfilesReload>;
}

/**
 * Reads the profiles file once over the fixed catalog, the built-in profiles and the variable's, and
 * answers the live harnesses, or why the file cannot be used, which stops the start.
 */
export async function loadLiveHarnesses(deps: {
  readonly fixed: HarnessCatalog;
  readonly trustSettings: ProviderTrustSettings;
  readonly file: HarnessProfilesFile;
  readonly envDenylist?: readonly string[] | undefined;
}): Promise<Result<LiveHarnesses, string>> {
  const { fixed, file } = deps;
  const first = await loadFrom(fixed, file, deps.envDenylist);
  if (!first.ok) {
    return first;
  }
  let loaded: FileProfiles = first.value;
  let reloads: Promise<unknown> = Promise.resolve();
  const catalog = liveCatalogOf(() => loaded.catalog);

  const reloadOnce = async (): Promise<ProfilesReload> => {
    const next = await loadFrom(fixed, file, deps.envDenylist);
    if (!next.ok) {
      return { kind: "kept", reason: next.error };
    }
    loaded = next.value;
    return { kind: "reloaded", providers: loaded.providers };
  };

  return ok({
    path: file.path,
    catalog,
    trustSettings: liveTrustSettingsOf(deps.trustSettings, catalog),
    fileProviders: (): readonly string[] => loaded.providers,
    fileSwitchesOf: (provider: string): readonly PipeModelSwitch[] | undefined =>
      loaded.switchOverrides.get(provider),
    check: async (): Promise<ProfilesCheck> => {
      const judged = await loadFrom(fixed, file, deps.envDenylist);
      if (!judged.ok) {
        return { kind: "refused", reason: judged.error };
      }
      return {
        kind: "usable",
        providers: judged.value.providers,
        warnings: warningsIn(judged.value.catalog),
      };
    },
    reload: (): Promise<ProfilesReload> => {
      const reload = reloads.then(reloadOnce);
      reloads = reload;
      return reload;
    },
  });
}

/** Reloads the profiles file and logs what came of it: the providers it now adds, or why nothing changed. */
export async function reloadHarnessProfiles(live: LiveHarnesses, logger: Logger): Promise<void> {
  const outcome = await live.reload();
  if (outcome.kind === "reloaded") {
    logProfileWarnings(live.catalog, logger);
    logger.info("reloaded the harness profiles file", { file: live.path, providers: outcome.providers });
    return;
  }
  logger.error("the harness profiles file was not reloaded; the daemon keeps the profiles it had", {
    file: live.path,
    reason: outcome.reason,
  });
}

/**
 * What the start says of the profiles: the ones the file added, when it added any, and, while `SEATD_HARNESS_PROFILES` is
 * set, that the variable is read only at start, so a reload never changes its profiles.
 */
export function logLoadedHarnessProfiles(
  live: LiveHarnesses,
  options: { readonly variable: string | undefined; readonly logger: Logger },
): void {
  const { variable, logger } = options;
  logProfileWarnings(live.catalog, logger);
  const providers = live.fileProviders();
  if (providers.length > 0) {
    logger.info("loaded the harness profiles file", { file: live.path, providers });
  }
  if (variable !== undefined) {
    logger.warn(`${variable} is read only at start; a reload reads only the profiles file`, {
      file: live.path,
    });
  }
}
