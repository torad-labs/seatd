/**
 * The form an arrival's start is written in. `ticks` is Linux's own: clock ticks since boot, `/proc/<pid>/stat`'s
 * field 22. `micros` is macOS's own: microseconds since 1970, the process's `kinfo_proc` start. Each names one life
 * of a pid on the host that writes it.
 */
type ArrivalForm = "ticks" | "micros";

/**
 * Only the shell carrying this hook invocation's marker may append to this record. `start` is the start of that
 * pid's life as it was read while the shell was running, in `form`: compared for equality, never computed with, so a
 * pid that later names another process is never taken for this one.
 */
type LaunchIdentity =
  | { readonly kind: "one"; readonly pid: number; readonly start: string; readonly form: ArrivalForm }
  | { readonly kind: "ambiguous" | "unidentified" | "unversioned" };

/**
 * The version every arrival begins with. A shim of an older build wrote `<pid> <start>` with none, in forms this
 * build no longer reads as its own (a start in epoch seconds reads like one in clock ticks): such a line, or one of a
 * version this build does not know, is `unversioned`. It says a launch was recorded and nothing of which process it
 * is, so it is answered as unknown, never as a process that has gone.
 */
const ARRIVAL_VERSION = "v1";
/** Its start is a positive decimal, as `@seatd/host/process-start` writes one. */
const ARRIVAL = /^v1 (?<pid>[1-9]\d*) (?<form>ticks|micros) (?<start>[1-9]\d{0,31})$/u;
/** A whole line that is an arrival of some version, this one's or not: a pid and a start, with or without a tag. */
const ANY_ARRIVAL = /^(?:v\d+ )?[1-9]\d* +\S/u;

function isArrivalForm(form: string | undefined): form is ArrivalForm {
  return form === "ticks" || form === "micros";
}

/** The form this host writes its own starts in, by its platform; none where seatd does not run. */
function ownFormOf(platform: string): ArrivalForm | undefined {
  if (platform === "linux") {
    return "ticks";
  }
  if (platform === "darwin") {
    return "micros";
  }
  return undefined;
}

/** One arrival as the shim writes it, with its newline. */
function arrivalLineOf(arrival: {
  readonly pid: number;
  readonly form: ArrivalForm;
  readonly start: string;
}): string {
  return `${ARRIVAL_VERSION} ${arrival.pid} ${arrival.form} ${arrival.start}\n`;
}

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
  const form = fields?.form;
  const start = fields?.start;
  if (pid <= 1 || !Number.isSafeInteger(pid) || start === undefined || !isArrivalForm(form)) {
    return { kind: "unidentified" };
  }
  return { kind: "one", pid, start, form };
}

/** Whether what a name's launch was recorded as is that launch's own token, and not that none can be told. */
function isToken(found: string | undefined): found is string {
  return found !== undefined && found !== "ambiguous" && found !== "unreadable";
}

export type { ArrivalForm, LaunchIdentity };
export { arrivalLineOf, isToken, launchIdentityOf, ownFormOf };
