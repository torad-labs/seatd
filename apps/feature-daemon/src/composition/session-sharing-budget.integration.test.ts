import { expect, setSystemTime, test } from "bun:test";
import { crowdedFacts } from "@seatd/host/_crowded-facts";
import type {
  OpenFiles,
  ProcessFact,
  ProcessFacts,
  ProcessIdentity,
  ProcessUse,
  Read,
} from "@seatd/host/process-facts.port";
import type { ProcessStart, StartForm } from "@seatd/host/process-start";
import { MAX_PROCESSES } from "#adapters/transcripts/observed-processes.ts";
import { bindableBeside } from "./_session-sharing-world.ts";

/*
 * What bounds a reading of who shares a session (26-session-identity.md): the processes it reads, never the clock. A
 * busy host gives a read no CPU while the clock runs on, and a reading that finished is the answer however long it
 * took; one with more processes than its budget is not read, and says so.
 */

/** How far the clock moves while the host answers one read: far past any time a reading was ever given. */
const HOUR_MS = 3_600_000;
/** More of the user's processes than 4,096, past what a pass over them was once limited to. */
const CROWD = 5000;

/** The host's reads, each taking an hour on the clock while the processes stand still. */
function takingAnHourEach(facts: ProcessFacts): ProcessFacts {
  const later = <Value>(read: () => Value): Value => {
    setSystemTime(new Date(Date.now() + HOUR_MS));
    return read();
  };
  return {
    isReadByThread: facts.isReadByThread,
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
    onTerminal: (device: number): Read<readonly number[]> => later(() => facts.onTerminal(device)),
    ofUser: (): Read<readonly number[]> => later(() => facts.ofUser()),
    inGroup: (pgid: number): Read<readonly number[]> => later(() => facts.inGroup(pgid)),
    startAs: (start: ProcessStart, form: StartForm): string | undefined => facts.startAs(start, form),
  };
}

test("a reading the clock says took hours still answers: a rival in its tree leaves both sessions bindable", async () => {
  try {
    expect(await bindableBeside("rival only", { readsOf: takingAnHourEach })).toEqual({
      canBindChosen: true,
      canBindOther: true,
    });
  } finally {
    setSystemTime();
  }
});

test("a rival with more processes than a scan's budget leaves neither session provably the writer's", async () => {
  expect(await bindableBeside("rival only", { rivalChildren: MAX_PROCESSES })).toEqual({
    canBindChosen: false,
    canBindOther: false,
  });
});

test("with more processes for the user than 4,096, a rival in its tree leaves both sessions bindable", async () => {
  const crowded = (facts: ProcessFacts): ProcessFacts => crowdedFacts(facts, { extra: CROWD });
  expect(await bindableBeside("rival only", { readsOf: crowded })).toEqual({
    canBindChosen: true,
    canBindOther: true,
  });
});
