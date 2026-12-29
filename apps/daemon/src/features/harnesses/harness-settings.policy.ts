import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { type Setting, settingNamed } from "#kernel/setting.ts";

/**
 * What the harnesses block reads beside its built-in profiles (docs/harness-profiles.md). The
 * variable is a JSON list of profiles, read once at start, so a change to it takes a restart.
 */
export const HARNESS_SETTINGS: { readonly harnessProfiles: Setting<string | undefined> } = Object.freeze({
  harnessProfiles: settingNamed<string | undefined>(SEATD_VARIABLE.harnessProfiles, undefined),
});
