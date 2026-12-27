import { setSystemTime } from "bun:test";
import type {
  OpenFiles,
  ProcessCpu,
  ProcessFact,
  ProcessFacts,
  ProcessIdentity,
  ProcessUse,
  Read,
} from "@seatd/host/process-facts.port";
import type { ProcessStart, StartForm } from "@seatd/host/process-start";

/*
 * A host that answers slowly, for the tests that show a reading's answer never depends on the clock
 * (26-session-identity.md). The tests' own list of the host's reads, so a read added to ProcessFacts is added here once;
 * the process fixtures (_process-scope-fixtures.ts, alteredFacts) keep the other list, for a test that alters one.
 */

/** How far the clock moves while the host answers one read: far past any time a reading was ever given. */
const HOUR_MS = 3_600_000;

/** The host's reads, each taking an hour on the clock while the processes stand still. */
function takingAnHourEach(facts: ProcessFacts): ProcessFacts {
  const later = <Value>(read: () => Value): Value => {
    setSystemTime(new Date(Date.now() + HOUR_MS));
    return read();
  };
  return {
    fact: (pid: number): Read<ProcessFact> => later(() => facts.fact(pid)),
    identity: (pid: number): Read<ProcessIdentity> => later(() => facts.identity(pid)),
    threads: (pid: number): Read<readonly string[]> => later(() => facts.threads(pid)),
    children: (pid: number): Read<readonly number[]> => later(() => facts.children(pid)),
    hasTerminalInputWait: (fact: ProcessFact): boolean => facts.hasTerminalInputWait(fact),
    openFiles: (pid: number, limit: number): Read<OpenFiles> => later(() => facts.openFiles(pid, limit)),
    openPaths: (pid: number, limit: number): Read<readonly string[]> =>
      later(() => facts.openPaths(pid, limit)),
    environment: (pid: number, names: readonly string[]): Read<ReadonlyMap<string, string | undefined>> =>
      later(() => facts.environment(pid, names)),
    use: (pid: number): Read<ProcessUse> => later(() => facts.use(pid)),
    cpu: (pid: number): Read<ProcessCpu> => later(() => facts.cpu(pid)),
    onTerminal: (device: number): Read<readonly number[]> => later(() => facts.onTerminal(device)),
    ofUser: (): Read<readonly number[]> => later(() => facts.ofUser()),
    inGroup: (pgid: number): Read<readonly number[]> => later(() => facts.inGroup(pgid)),
    startAs: (start: ProcessStart, form: StartForm): string | undefined => facts.startAs(start, form),
  };
}

export { takingAnHourEach };
