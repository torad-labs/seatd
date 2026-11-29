import { type Setting, settingNamed } from "#kernel/setting.ts";

/** The seats a daemon runs at once while `SEATD_MAX_SEATS` is unset (19-contracts.md section 10.4). */
const MAX_SEATS_DEFAULT = 64;

/**
 * The variables the seats block reads (19-contracts.md section 1, sections 10.2 to 10.5): how many seats
 * may run, the memory each seat's scope may use, the CPU and IO weight it runs at, whether a seat may run
 * scopeless, where trust finds a provider, and where the seats' terminals live. Each is read at start, so a
 * change takes a restart.
 */
export const SEAT_SETTINGS: {
  readonly maxSeats: Setting<number>;
  readonly memoryHigh: Setting<string>;
  readonly memoryMax: Setting<string>;
  readonly memorySwapMax: Setting<string>;
  readonly cpuWeight: Setting<number | undefined>;
  readonly ioWeight: Setting<number | undefined>;
  readonly allowUncapped: Setting<boolean>;
  readonly localHarnessBin: Setting<string | undefined>;
  readonly providerBinDir: Setting<string | undefined>;
  readonly terminalHolder: Setting<"on" | "off">;
} = Object.freeze({
  maxSeats: settingNamed(["SEATD_MAX_SEATS", "TORAD_SEATD_MAX_SEATS"], MAX_SEATS_DEFAULT),
  memoryHigh: settingNamed(["SEATD_SEAT_MEMORY_HIGH", "TORAD_SEAT_MEMORY_HIGH"], "4G"),
  memoryMax: settingNamed(["SEATD_SEAT_MEMORY_MAX", "TORAD_SEAT_MEMORY_MAX"], "6G"),
  memorySwapMax: settingNamed(["SEATD_SEAT_MEMORY_SWAP_MAX", "TORAD_SEAT_MEMORY_SWAP_MAX"], "1G"),
  // New with seat groups (28-seat-groups.md), so they have no old names. Unset gives each scope the default weight
  // of 100 and holds a spawn's own weight to it.
  cpuWeight: settingNamed<number | undefined>(["SEATD_SEAT_CPU_WEIGHT"], undefined),
  ioWeight: settingNamed<number | undefined>(["SEATD_SEAT_IO_WEIGHT"], undefined),
  // The legacy's typo alias is part of its shipped contract (`Main.kt:732-735`), so it is read too.
  allowUncapped: settingNamed(
    ["SEATD_ALLOW_UNCAPPED", "TORAD_SEATD_ALLOW_UNCAPPED", "TORAD_SEATD_ALLOW_UNCAPED"],
    false,
  ),
  localHarnessBin: settingNamed<string | undefined>(
    ["SEATD_LOCAL_HARNESS_BIN", "TORAD_SEATD_LOCAL_HARNESS_BIN"],
    undefined,
  ),
  providerBinDir: settingNamed<string | undefined>(
    ["SEATD_PROVIDER_BIN_DIR", "TORAD_SEATD_PROVIDER_BIN_DIR"],
    undefined,
  ),
  // New with the terminal holder, so it has no old name (20-terminal-holder.md section 6.5).
  terminalHolder: settingNamed<"on" | "off">(["SEATD_TERMINAL_HOLDER"], "on"),
});
