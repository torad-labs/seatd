import { readFileSync } from "node:fs";
import type { ProcessStart, StartForm } from "../process-start.ts";
import { utcCtimeOf } from "../utc-ctime.ts";
import { codeOf } from "./proc-root.ts";
import { USEC_PER_TICK } from "./stat-line.ts";

/*
 * How Linux writes one of its starts in each form a program may record it in. A Linux ProcessStart is clock ticks since
 * boot, /proc/<pid>/stat's field 22, which is what Claude Code records there. Its second is the boot's, /proc/stat's
 * `btime`, plus the whole seconds of its ticks, which is how procps's `ps -o lstart=` dates a process, so the ctime form
 * is what `LC_ALL=C TZ=UTC ps -o lstart= -p <pid>` prints on Linux, as on macOS. The boot's second is read once.
 */

const BOOT_SECOND = /^btime (?<seconds>\d+)$/mu;
const USEC_PER_SECOND = 1_000_000;
const TICKS_PER_SECOND: number = USEC_PER_SECOND / USEC_PER_TICK;
const UNREADABLE_STAT_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "EACCES",
  "EPERM",
  "ENOTDIR",
  "EISDIR",
]);

/** The second the host booted, from `<procRoot>/stat`, or undefined where it cannot be read. */
function bootSecondOf(procRoot: string): number | undefined {
  try {
    const seconds = Number(BOOT_SECOND.exec(readFileSync(`${procRoot}/stat`, "utf8"))?.groups?.seconds);
    if (Number.isSafeInteger(seconds) && seconds > 0) {
      return seconds;
    }
  } catch (error) {
    const code = codeOf(error);
    if (code !== undefined && UNREADABLE_STAT_CODES.has(code)) {
      return undefined;
    }
    throw error;
  }
  return undefined;
}

/** A Linux ProcessStart, as it is or as ctime writes its second in UTC, the boot's second read from `procRoot` once. */
export function linuxStartsAs(
  procRoot: string,
): (start: ProcessStart, form: StartForm) => string | undefined {
  let bootSecond: number | undefined;
  return (start: ProcessStart, form: StartForm): string | undefined => {
    if (form === "start") {
      return start;
    }
    bootSecond ??= bootSecondOf(procRoot);
    if (bootSecond === undefined) {
      return undefined;
    }
    return utcCtimeOf(bootSecond + Math.floor(Number(start) / TICKS_PER_SECOND));
  };
}
