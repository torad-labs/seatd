import { dlopen, FFIType, type Library } from "bun:ffi";

/* Linux's alarm(2), for the alarm watchdog's test on a second kernel; libc opens at the first call, never at load. */

const ALARM_SYMBOLS = { alarm: { args: [FFIType.u32], returns: FFIType.u32 } } as const;
let libc: Library<typeof ALARM_SYMBOLS> | undefined;

export function linuxAlarm(seconds: number): number {
  libc ??= dlopen("libc.so.6", ALARM_SYMBOLS);
  return libc.symbols.alarm(seconds);
}
