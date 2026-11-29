/** Options owned by `seat`, before the command it launches. */
const SEAT_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "--name",
  "-s",
  "-n",
  "--root",
  "--group",
  "-g",
  "--work",
  "-w",
  "--work-dir",
  "-C",
  "--model",
  "-m",
  "--effort",
  "--env",
  "-e",
]);

const SEAT_SWITCH_OPTIONS: ReadonlySet<string> = new Set([
  "--detach",
  "-d",
  "--json",
  "--read-only",
  "--help",
  "-h",
]);

export { SEAT_SWITCH_OPTIONS, SEAT_VALUE_OPTIONS };
