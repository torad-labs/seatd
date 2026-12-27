import type { HarnessProfilesCheck, ProfilesCheck } from "#features/harnesses/harness-profiles-check.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { DaemonConfig } from "./daemon-config.ts";
import type { LiveHarnesses } from "./harness-profiles.ts";
import { createModelSwitchSource, type ModelSwitchSource } from "./model-switch-source.ts";

/*
 * How the daemon root keeps a pipe seat's model switches current (docs/harness-profiles.md, "Desktop model switches
 * from Splice's harness map"): the source looks at the maps as each plan is composed, the start and each reload look
 * too, and `seatd doctor`'s profiles check is told the switches in force.
 */

/** The source over the live harnesses, its maps looked at once as the daemon starts, each change logged to `logger`. */
function switchSourceFor(config: DaemonConfig, harnesses: LiveHarnesses, logger: Logger): ModelSwitchSource {
  const source = createModelSwitchSource({
    harnesses,
    fixed: config.harnesses,
    homeDir: config.trustSettings.homeDir,
    allowHomeHarnessMap: config.trustSettings.execPolicy !== "profiles",
    logger,
  });
  source.refresh();
  return source;
}

/** Reloads the profiles file, then looks at the maps its profiles name, logging any failure without crashing. */
async function reloadWithMaps(
  reload: () => Promise<void>,
  source: ModelSwitchSource,
  options?: { readonly logger?: Logger | undefined },
): Promise<void> {
  try {
    await reload();
  } catch (error) {
    options?.logger?.error("reloading harness profiles on SIGHUP failed", { error });
  }
  try {
    source.refresh();
  } catch (error) {
    options?.logger?.error("refreshing model switch maps on SIGHUP failed", { error });
  }
}

/** The profiles check `seatd doctor` asks, with the model switches in force and where each came from. */
function profilesCheckWithSwitches(
  harnesses: LiveHarnesses,
  source: ModelSwitchSource,
): HarnessProfilesCheck {
  return {
    path: harnesses.path,
    check: async (): Promise<ProfilesCheck> => {
      const checked = await harnesses.check();
      if (checked.kind !== "usable") {
        return checked;
      }
      source.refresh();
      return { ...checked, switches: source.describe() };
    },
  };
}

export { profilesCheckWithSwitches, reloadWithMaps, switchSourceFor };
