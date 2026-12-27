import type { DaemonConfig } from "./daemon-config.ts";

/*
 * Every setting the daemon reads, under its seatd name and its old one (docs/cli-reference.md section 1),
 * with a value that differs from the default, how to see it, and a value the daemon refuses.
 */

/** One setting of the daemon's environment, as the names test checks it. */
export interface NamedSetting {
  readonly current: string;
  readonly former: string;
  readonly given: string;
  readonly other: string;
  seen(config: DaemonConfig): unknown;
  readonly expected: unknown;
  readonly refused?: string;
}

export const NAMED_SETTINGS: readonly NamedSetting[] = [
  {
    current: "SEATD_MAX_SEATS",
    former: "TORAD_SEATD_MAX_SEATS",
    given: "12",
    other: "13",
    seen: (config: DaemonConfig): number => config.seatLimits.maxSeats,
    expected: 12,
    refused: "0",
  },
  {
    current: "SEATD_LOG_LEVEL",
    former: "TORAD_SEATD_LOG_LEVEL",
    given: "warn",
    other: "error",
    seen: (config: DaemonConfig): DaemonConfig["logLevel"] => config.logLevel,
    expected: "warn",
    refused: "debug",
  },
  {
    current: "SEATD_ROLES",
    former: "TORAD_SEATD_ROLES",
    given: "gym",
    other: "judge",
    seen: (config: DaemonConfig): DaemonConfig["roles"] => config.roles,
    expected: ["gym"],
    refused: "Host",
  },
  {
    current: "SEATD_HARNESS_PROFILES",
    former: "TORAD_SEATD_HARNESS_PROFILES",
    given: JSON.stringify([{ provider: "quill", executable: "quill" }]),
    other: "[]",
    seen: (config: DaemonConfig): string | undefined => config.harnesses.profileOf("quill")?.provider,
    expected: "quill",
    refused: "{",
  },
  {
    current: "SEATD_LOCAL_HARNESS_BIN",
    former: "TORAD_SEATD_LOCAL_HARNESS_BIN",
    given: "/opt/h/openclaw",
    other: "/opt/i/openclaw",
    seen: (config: DaemonConfig): string | undefined => config.trustSettings.localHarnessOverride,
    expected: "/opt/h/openclaw",
    refused: "openclaw",
  },
  {
    current: "SEATD_PROVIDER_BIN_DIR",
    former: "TORAD_SEATD_PROVIDER_BIN_DIR",
    given: "/srv/bin",
    other: "/srv/sbin",
    seen: (config: DaemonConfig): string | undefined => config.trustSettings.providerBinDirOverride,
    expected: "/srv/bin",
    refused: "srv/bin",
  },
  {
    current: "SEATD_SEAT_MEMORY_HIGH",
    former: "TORAD_SEAT_MEMORY_HIGH",
    given: "2G",
    other: "3G",
    seen: (config: DaemonConfig): string | undefined => config.seatLimits.scopeLimits.memoryHigh,
    expected: "2G",
    refused: "lots",
  },
  {
    current: "SEATD_SEAT_MEMORY_MAX",
    former: "TORAD_SEAT_MEMORY_MAX",
    given: "5G",
    other: "7G",
    seen: (config: DaemonConfig): string | undefined => config.seatLimits.scopeLimits.memoryMax,
    expected: "5G",
    refused: "0",
  },
  {
    current: "SEATD_SEAT_MEMORY_SWAP_MAX",
    former: "TORAD_SEAT_MEMORY_SWAP_MAX",
    given: "0",
    other: "2G",
    seen: (config: DaemonConfig): string | undefined => config.seatLimits.scopeLimits.memorySwapMax,
    expected: "0",
    refused: "lots",
  },
  {
    current: "SEATD_ALLOW_UNCAPPED",
    former: "TORAD_SEATD_ALLOW_UNCAPPED",
    given: "1",
    other: "0",
    seen: (config: DaemonConfig): boolean => config.isUncappedAllowed,
    expected: true,
  },
  {
    current: "SEATD_SCREEN_ENGINE_LIBRARY",
    former: "TORAD_SEATD_SCREEN_ENGINE_LIBRARY",
    given: "/secret/one.so",
    other: "/secret/two.so",
    seen: (config: DaemonConfig): string | undefined => config.screenEngineLibrary,
    expected: "/secret/one.so",
  },
];
