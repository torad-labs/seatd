import type { ProcessStart, StartForm } from "../process-start.ts";
import { utcCtimeOf } from "../utc-ctime.ts";

/*
 * How macOS writes one of its starts in each form a program may record it in (.dev/plans/macos-support, milestone 09).
 * A macOS ProcessStart is microseconds since 1970 (proc-info.ts), so its second is all but its last six digits. Claude
 * Code records its own start on macOS as `LC_ALL=C TZ=UTC ps -o lstart= -p <pid>` prints it, trimmed: ps writes the
 * process's start second with strftime's %c, which in the C locale is "%a %b %e %H:%M:%S %Y", the day padded with a
 * space. Read from Claude Code 2.1.175 on an Apple Silicon Mac and from 2.1.328's darwin-arm64 build.
 */

const MICROS_DIGITS = 6;

/** `start`, a macOS ProcessStart, as it is or as ctime writes its second in UTC. */
export function darwinStartAs(start: ProcessStart, form: StartForm): string | undefined {
  if (form === "start") {
    return start;
  }
  return utcCtimeOf(Number(start.slice(0, -MICROS_DIGITS) || "0"));
}
