/**
 * Only the shell carrying this hook invocation's marker may append to this record. `start` is the start of that
 * pid's life as the shim read it, in a form the host's process reads write (`@seatd/host/process-start`): compared
 * for equality, never computed with, so a pid that later names another process is never taken for this one.
 */
type LaunchIdentity =
  | { readonly kind: "one"; readonly pid: number; readonly start: string }
  | { readonly kind: "ambiguous" | "unidentified" | "unversioned" };

/**
 * The version every arrival begins with. A shim of an older build wrote `<pid> <start>` with none, in forms this
 * build no longer reads as its own (a start in epoch seconds reads like one in clock ticks): such a line, or one of a
 * version this build does not know, is `unversioned`. It says a launch was recorded and nothing of which process it
 * is, so it is answered as unknown, never as a process that has gone.
 */
const ARRIVAL_VERSION = "v1";
const ARRIVAL = /^v1 (?<pid>[1-9]\d*) +(?<start>\S.*?)\s*$/u;
/** A whole line that is an arrival of some version, this one's or not: a pid and a start, with or without a tag. */
const ANY_ARRIVAL = /^(?:v\d+ )?[1-9]\d* +\S/u;
/**
 * The two forms a shim writes a start in: Linux's clock ticks since boot (`/proc/<pid>/stat`), and the start's second
 * as C's ctime writes it in UTC (`ps -o lstart=`). Anything else is no start, and names no process.
 */
const START = /^(?:[1-9]\d{0,31}|[A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]\d \d{2}:\d{2}:\d{2} \d{4})$/u;

/**
 * No arrival, a torn write, an arrival with no start, a repeated invocation, or an arrival of another version never
 * authorizes a signal.
 */
function launchIdentityOf(arrivals: string): LaunchIdentity {
  const end = arrivals.indexOf("\n");
  if (end < 0) {
    return { kind: "unidentified" };
  }
  if (end !== arrivals.length - 1) {
    return { kind: "ambiguous" };
  }
  const line = arrivals.slice(0, end);
  if (!line.startsWith(`${ARRIVAL_VERSION} `) && ANY_ARRIVAL.test(line)) {
    return { kind: "unversioned" };
  }
  const fields = ARRIVAL.exec(line)?.groups;
  const pid = Number(fields?.pid);
  const start = fields?.start;
  if (pid <= 1 || !Number.isSafeInteger(pid) || start === undefined || !START.test(start)) {
    return { kind: "unidentified" };
  }
  return { kind: "one", pid, start };
}

export type { LaunchIdentity };
export { ARRIVAL_VERSION, launchIdentityOf };
