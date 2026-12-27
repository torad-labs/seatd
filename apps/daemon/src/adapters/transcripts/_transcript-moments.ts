/** When the daemon stamped the first seat's process start in the locator tests. */
const PROCESS_START_MS: number = Date.parse("2026-10-16T12:00:00.000Z");
const SECOND_MS = 1000;

/** An hour, as far before a process's start as the record or rollout of an earlier process is put. */
const AN_HOUR_MS = 3_600_000;

/** A rollout begun this long after the process it belongs to started: its first turn lands at once. */
const BEGUN_SOON_AFTER_START_MS = 500;

/** A rollout begun a little under a second after its process started, with no other in reach to be taken for it. */
const LONE_ROLLOUT_BEGUN_MS = 900;

/** The rollout a process started two seconds after the first begins, half a second after its own start. */
const LATER_SEAT_ROLLOUT_BEGUN_MS = 2500;

/** A seat's process started three seconds in, as a restart of it would be, and the rollout it begins. */
const RESTARTED_SEAT_START_MS = 3000;
const RESTARTED_SEAT_ROLLOUT_BEGUN_MS = 3500;

export {
  AN_HOUR_MS,
  BEGUN_SOON_AFTER_START_MS,
  LATER_SEAT_ROLLOUT_BEGUN_MS,
  LONE_ROLLOUT_BEGUN_MS,
  PROCESS_START_MS,
  RESTARTED_SEAT_ROLLOUT_BEGUN_MS,
  RESTARTED_SEAT_START_MS,
  SECOND_MS,
};
