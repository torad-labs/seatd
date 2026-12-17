import type { Read } from "../process-facts.port.ts";

/* What a failed read of macOS's process table says (process-facts.adapter.ts). */

const ESRCH = 3;

export function unreadable<Value>(reason: string): Read<Value> {
  return { kind: "unreadable", reason };
}

/** A failed libproc or sysctl call: ESRCH is no such process, and anything else may be one this user cannot read. */
export function failed<Value>(call: string, errno: number): Read<Value> {
  if (errno === ESRCH) {
    return { kind: "absent" };
  }
  return unreadable(`${call} failed with errno ${errno}`);
}
