/** Only the shell carrying this hook invocation's marker may append to this record. */
type LaunchIdentity =
  | { readonly kind: "one"; readonly pid: number; readonly atMs: number }
  | { readonly kind: "ambiguous" | "unidentified" };

const MS_PER_SECOND = 1000;
const ARRIVAL = /^(?<pid>[1-9]\d*) (?<seconds>[1-9]\d*)$/u;

/** No arrival, a torn write, or a repeated invocation never authorizes a signal. */
function launchIdentityOf(arrivals: string): LaunchIdentity {
  const end = arrivals.indexOf("\n");
  if (end < 0) {
    return { kind: "unidentified" };
  }
  if (end !== arrivals.length - 1) {
    return { kind: "ambiguous" };
  }
  const fields = ARRIVAL.exec(arrivals.slice(0, end))?.groups;
  const pid = Number(fields?.pid);
  const atMs = Number(fields?.seconds) * MS_PER_SECOND;
  if (pid <= 1 || !Number.isSafeInteger(pid) || !Number.isSafeInteger(atMs)) {
    return { kind: "unidentified" };
  }
  return { kind: "one", pid, atMs };
}

export type { LaunchIdentity };
export { launchIdentityOf };
