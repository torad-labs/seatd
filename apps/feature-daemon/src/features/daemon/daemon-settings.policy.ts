import { type Setting, settingNamed } from "#kernel/setting.ts";

/**
 * The variables the daemon block reads: how much it logs, and the extensions it is told to run, which it
 * refuses since none ships (17-evaluation-layer.md section 6.1). Each is read at start, so a change takes
 * a restart.
 */
export const DAEMON_SETTINGS: {
  readonly logLevel: Setting<"info" | "warn" | "error">;
  readonly extensions: Setting<string | undefined>;
} = Object.freeze({
  logLevel: settingNamed<"info" | "warn" | "error">(["SEATD_LOG_LEVEL", "TORAD_SEATD_LOG_LEVEL"], "info"),
  extensions: settingNamed<string | undefined>(["SEATD_EXTENSIONS", "TORAD_SEATD_EXTENSIONS"], undefined),
});
