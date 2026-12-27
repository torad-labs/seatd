import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { type Setting, settingNamed } from "#kernel/setting.ts";

/**
 * What the harnesses block reads beside its built-in profiles (docs/harness-profiles.md section 3). The
 * variable is a JSON list of profiles, read once at start, so a change to it takes a restart.
 */
export const HARNESS_SETTINGS: { readonly harnessProfiles: Setting<string | undefined> } = Object.freeze({
  harnessProfiles: settingNamed<string | undefined>(SEATD_VARIABLE.harnessProfiles, undefined),
});

/**
 * The file in the root the configured harness profiles are read from, at start and again on each SIGHUP,
 * the one setting that changes while the daemon runs (docs/harness-profiles.md section 3). Only the daemon
 * reads it, so it is not among the protocol's `ROOT_FILE` names, which the clients share.
 */
export const HARNESS_PROFILES_FILE = "harness-profiles.json";
