import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { DEFAULT_WEIGHT } from "#kernel/seat-caps.ts";
import { type Setting, settingNamed } from "#kernel/setting.ts";

/**
 * The variables the groups block reads (28-seat-groups.md): the most a caller may set each of a group's caps to. A
 * limit's ceiling is unset by default, since a group's limit only ever holds its seats tighter than their own caps; a
 * weight's is the default of 100, since a heavier group takes CPU and IO from the rest. Memory ceilings are sizes in
 * seatd's cap grammar; the others are numbers, a quota in percent of one CPU. New with groups, so they have no old
 * names. Read at start, so a change takes a restart.
 */
export const GROUP_SETTINGS: {
  readonly memoryHighCeiling: Setting<string | undefined>;
  readonly memoryMaxCeiling: Setting<string | undefined>;
  readonly cpuQuotaCeiling: Setting<string | undefined>;
  readonly tasksMaxCeiling: Setting<number | undefined>;
  readonly cpuWeightCeiling: Setting<number>;
  readonly ioWeightCeiling: Setting<number>;
} = Object.freeze({
  memoryHighCeiling: settingNamed<string | undefined>(SEATD_VARIABLE.groupMemoryHighCeiling, undefined),
  memoryMaxCeiling: settingNamed<string | undefined>(SEATD_VARIABLE.groupMemoryMaxCeiling, undefined),
  cpuQuotaCeiling: settingNamed<string | undefined>(SEATD_VARIABLE.groupCpuQuotaCeiling, undefined),
  tasksMaxCeiling: settingNamed<number | undefined>(SEATD_VARIABLE.groupTasksMaxCeiling, undefined),
  cpuWeightCeiling: settingNamed(SEATD_VARIABLE.groupCpuWeightCeiling, DEFAULT_WEIGHT),
  ioWeightCeiling: settingNamed(SEATD_VARIABLE.groupIoWeightCeiling, DEFAULT_WEIGHT),
});
