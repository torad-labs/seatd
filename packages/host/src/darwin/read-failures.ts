import { type Read, unreadable } from "../process-facts.port.ts";

const ESRCH = 3;

/** A failed libproc or sysctl call: ESRCH is no such process, and anything else may be one this user cannot read. */
export function failed(call: string, errno: number): Read<never> {
  if (errno === ESRCH) {
    return { kind: "absent" };
  }
  return unreadable(`${call} failed with errno ${errno}`);
}
