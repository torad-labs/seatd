import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { type Setting, settingNamed } from "#kernel/setting.ts";

/**
 * The variable the screen block reads: the screen engine's library path, which overrides the engine's own
 * default. Read at start, so a change takes a restart.
 */
export const SCREEN_SETTINGS: { readonly screenEngineLibrary: Setting<string | undefined> } = Object.freeze({
  screenEngineLibrary: settingNamed<string | undefined>(SEATD_VARIABLE.screenEngineLibrary, undefined),
});
