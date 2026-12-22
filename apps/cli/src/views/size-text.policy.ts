/** The binary units a size is said in, each 1024 of the one before it. */
const SIZE_UNITS = ["B", "K", "M", "G", "T", "P"] as const;
const PER_UNIT = 1024;
/** One decimal place, as `5.2G` has. */
const TENTHS = 10;
const USEC_PER_SECOND = 1_000_000;
const SECONDS_PER_MINUTE = 60;
const MINUTES_PER_HOUR = 60;

/** A figure with at most one decimal place, and none when it is whole: 5.2, 8. */
function tenthsText(figure: number, toWhole: (tenths: number) => number = Math.round): string {
  return String(toWhole(figure * TENTHS) / TENTHS);
}

function sizeWith(bytes: number, toWhole: (tenths: number) => number): string {
  let figure = bytes;
  let unit = 0;
  while (figure >= PER_UNIT && unit < SIZE_UNITS.length - 1) {
    figure /= PER_UNIT;
    unit += 1;
  }
  return `${tenthsText(figure, toWhole)}${SIZE_UNITS[unit] ?? ""}`;
}

/** A size in bytes as a person reads it: `5.2G`, `8G`, `512M`, `0B`, in the units `groupSet` takes. */
export function sizeText(bytes: number): string {
  return sizeWith(bytes, Math.round);
}

/** The same, never said to be more than it is: a size just under 14G reads `13.9G`, so it is not taken for 14G. */
export function sizeTextAtMost(bytes: number): string {
  return sizeWith(bytes, Math.floor);
}

/** CPU time in microseconds as a person reads it: `4.5s`, `1m30s`, `2h05m`. */
export function cpuTimeText(usec: number): string {
  const seconds = usec / USEC_PER_SECOND;
  if (seconds < SECONDS_PER_MINUTE) {
    return `${tenthsText(seconds)}s`;
  }
  const minutes = Math.floor(seconds / SECONDS_PER_MINUTE);
  if (minutes < MINUTES_PER_HOUR) {
    return `${minutes}m${String(Math.floor(seconds % SECONDS_PER_MINUTE)).padStart(2, "0")}s`;
  }
  const hours = Math.floor(minutes / MINUTES_PER_HOUR);
  return `${hours}h${String(minutes % MINUTES_PER_HOUR).padStart(2, "0")}m`;
}
