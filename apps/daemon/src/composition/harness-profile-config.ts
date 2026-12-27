import type { PipeModelSwitch } from "@seatd/pipe-plan/model-switch";
import { isFields } from "@seatd/pipe-plan/profile-fields";
import { parseConfiguredProfiles } from "#features/harnesses/configured-profile.policy.ts";
import type { HarnessProfile } from "#features/harnesses/harness.types.ts";
import {
  addConfiguredProfiles,
  buildHarnessCatalog,
  type HarnessCatalog,
} from "#features/harnesses/harness-catalog.policy.ts";
import { isSeatEnvKeyDelivered } from "#features/seats/spawn-env.policy.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import { CONTAINMENT_VARIABLES } from "./containment-variables.ts";

interface ProfileConfigOptions {
  readonly defaults?: readonly HarnessProfile[] | undefined;
  readonly envDenylist?: readonly string[] | undefined;
}

/** The providers whose entry in the file's `entries` names `pipeModelSwitches`, with what their profile holds then. */
function switchOverridesIn(
  text: string,
  profiles: readonly HarnessProfile[],
): ReadonlyMap<string, readonly PipeModelSwitch[]> {
  const entries: unknown = JSON.parse(text);
  const overrides = new Map<string, readonly PipeModelSwitch[]>();
  if (!Array.isArray(entries)) {
    return overrides;
  }
  for (const [index, entry] of entries.entries()) {
    const profile = profiles[index];
    if (profile !== undefined && isFields(entry) && Object.hasOwn(entry, "pipeModelSwitches")) {
      overrides.set(profile.provider, profile.pipeModelSwitches ?? []);
    }
  }
  return overrides;
}

/** Environment and file profiles must describe endpoint keys the actual launch environment delivers. */
function configuredProfilesFrom(
  json: string | undefined,
  options: ProfileConfigOptions = {},
): Result<readonly HarnessProfile[], string> {
  if (json === undefined) {
    return ok([]);
  }
  const configured = parseConfiguredProfiles(json, options.defaults);
  if (!configured.ok) {
    return configured;
  }
  for (const [index, profile] of configured.value.entries()) {
    const key = profile.endpointEnvKey;
    const delivery = { denylist: options.envDenylist, containmentVariables: CONTAINMENT_VARIABLES };
    if (key !== undefined && !isSeatEnvKeyDelivered(key, delivery)) {
      return err(
        `profile ${index + 1} (${profile.provider}): endpointEnv '${key}' is a variable a seat's start strips or sets itself, so it would never carry the endpoint`,
      );
    }
  }
  return configured;
}

export function harnessCatalogFrom(
  json: string | undefined,
  options: ProfileConfigOptions = {},
): Result<HarnessCatalog, string> {
  const configured = configuredProfilesFrom(json, options);
  if (!configured.ok) {
    return configured;
  }
  return buildHarnessCatalog(configured.value);
}

/** The catalog the profiles file gives over the fixed one, and the providers the file added to it. */
export interface FileProfiles {
  readonly catalog: HarnessCatalog;
  readonly providers: readonly string[];
  /**
   * The `pipeModelSwitches` the file itself sets, by provider, which win over Splice's map per prefix
   * (docs/harness-profiles.md, "Desktop model switches from Splice's harness map"). A provider the file sets none for
   * is not here, even when the catalog's profile has switches from its defaults.
   */
  readonly switchOverrides: ReadonlyMap<string, readonly PipeModelSwitch[]>;
}

/**
 * The profiles file's text over the fixed catalog, the built-in profiles and the variable's: a patch entry finds
 * the profile it patches among them. `seatd doctor` judges the file by this same reading.
 */
export function fileProfilesOver(
  fixed: HarnessCatalog,
  text: string,
  options: { readonly envDenylist?: readonly string[] | undefined } = {},
): Result<FileProfiles, string> {
  const configured = configuredProfilesFrom(text, {
    defaults: fixed.profiles,
    envDenylist: options.envDenylist,
  });
  if (!configured.ok) {
    return configured;
  }
  const catalog = addConfiguredProfiles(fixed, configured.value);
  if (!catalog.ok) {
    return catalog;
  }
  return ok({
    catalog: catalog.value,
    providers: configured.value.map((profile) => profile.provider),
    switchOverrides: switchOverridesIn(text, configured.value),
  });
}
