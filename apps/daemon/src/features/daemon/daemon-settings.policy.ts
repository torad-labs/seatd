import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { type Setting, settingNamed } from "#kernel/setting.ts";

/** The variable the daemon block reads: how much it logs. It is read at start, so a change takes a restart. */
export const DAEMON_SETTINGS: {
  readonly logLevel: Setting<"info" | "warn" | "error">;
} = Object.freeze({
  logLevel: settingNamed<"info" | "warn" | "error">(SEATD_VARIABLE.logLevel, "info"),
});
