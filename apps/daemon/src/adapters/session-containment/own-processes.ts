import type { ProcessFacts } from "@seatd/host/process-facts.port";

/*
 * The daemon's own processes, as session containment leaves them out of every seat: the daemon and its terminal holder.
 * A daemon started by hand inside a seat carries that seat's scope id, and so does a holder a daemon of an earlier build
 * started there, so by the id alone a stop of that seat would freeze and kill the very daemon making it, and the
 * terminals of every other seat with the holder.
 */

/** One of the daemon's own processes: its pid, and its start where the daemon read one. */
interface OwnProcess {
  readonly pid: number;
  readonly start?: string | undefined;
}

/** The daemon's own processes now, asked at each pass, since the holder changes when one is replaced. */
type OwnProcesses = () => readonly OwnProcess[];

/**
 * The pids of the daemon's own processes that still name them. A pid whose process has another start now is the host's to
 * give a seat's process, so it is left in; one the host will not answer for is kept as the daemon's own.
 */
function sparedOf(deps: {
  readonly facts: ProcessFacts;
  readonly ownProcesses: OwnProcesses;
}): ReadonlySet<number> {
  const own = deps.ownProcesses().filter(({ pid, start }) => {
    if (start === undefined) {
      return true;
    }
    const now = deps.facts.identity(pid);
    return now.kind === "unreadable" || (now.kind === "known" && now.value.start === start);
  });
  return new Set(own.map(({ pid }) => pid));
}

export type { OwnProcess, OwnProcesses };
export { sparedOf };
