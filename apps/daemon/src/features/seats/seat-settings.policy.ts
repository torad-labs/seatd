import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { type Setting, settingNamed } from "#kernel/setting.ts";

/** The seats a daemon runs at once while `SEATD_MAX_SEATS` is unset (docs/agent-integration.md section 10.4). */
const MAX_SEATS_DEFAULT = 64;

/**
 * The variables the seats block reads (docs/agent-integration.md section 1, sections 10.2 to 10.5): how many seats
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
  maxSeats: settingNamed(SEATD_VARIABLE.maxSeats, MAX_SEATS_DEFAULT),
  memoryHigh: settingNamed(SEATD_VARIABLE.seatMemoryHigh, "4G"),
  memoryMax: settingNamed(SEATD_VARIABLE.seatMemoryMax, "6G"),
  memorySwapMax: settingNamed(SEATD_VARIABLE.seatMemorySwapMax, "1G"),
  // New with seat groups (28-seat-groups.md), so they have no old names. Unset gives each scope the default weight
  // of 100 and holds a spawn's own weight to it.
  cpuWeight: settingNamed<number | undefined>(SEATD_VARIABLE.seatCpuWeight, undefined),
  ioWeight: settingNamed<number | undefined>(SEATD_VARIABLE.seatIoWeight, undefined),
  allowUncapped: settingNamed(SEATD_VARIABLE.allowUncapped, false),
  localHarnessBin: settingNamed<string | undefined>(SEATD_VARIABLE.localHarnessBin, undefined),
  providerBinDir: settingNamed<string | undefined>(SEATD_VARIABLE.providerBinDir, undefined),
  // New with the terminal holder, so it has no old name (docs/architecture.md section 6.5).
  terminalHolder: settingNamed<"on" | "off">(SEATD_VARIABLE.terminalHolder, "on"),
});
