import { expect, setSystemTime, test } from "bun:test";
import type {
  OpenFiles,
  ProcessFact,
  ProcessFacts,
  ProcessIdentity,
  ProcessUse,
  Read,
} from "@seatd/host/process-facts.port";
import type { ProcessStart, StartForm } from "@seatd/host/process-start";
import { SCOPE_VARIABLE } from "@seatd/host/scope-variables";
import { createSessionMembership } from "@seatd/host/session-membership";
import type { SessionInspection } from "@seatd/protocol/verb-session-identity";
import { alterableFacts } from "#adapters/transcripts/_process-scope-fixtures.ts";
import { seatNamed, withAsyncHome } from "#adapters/transcripts/_transcript-locator-fixtures.ts";
import { codexRoot, holdRollouts, writeRollout } from "#adapters/transcripts/_transcript-rollouts.ts";
import { createProcessObserver } from "#adapters/transcripts/process-observation.adapter.ts";
import { createTranscriptAdapter } from "#adapters/transcripts/transcript.adapter.ts";
import { createSessionBindingRepositoryMemory } from "#features/sessions/session-binding.repository.memory.ts";
import type { SessionIdentity } from "#features/sessions/session-identity.port.ts";

/*
 * The inspection a person is shown right after the daemon's own change (26-session-identity.md): Use selected session
 * and Clear saved selection each answer with a new reading of the seat, and that reading is the real one however long
 * the host took to answer. A reading once stopped at a 50 ms deadline, so on a busy host the page showed "unknown"
 * after a change that had been made, and a browser journey waited for the real state until it timed out. Here every
 * read of the host takes an hour on the test's clock, with the processes standing still.
 */

/** How far the clock moves while the host answers one read: far past any time a reading was ever given. */
const HOUR_MS = 3_600_000;
const SEAT = "writer";
const SCOPE = `seatd-spawn-${SEAT}-${crypto.randomUUID()}.scope`;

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

/** The seat the daemon serves, and the one process of it the test can make read as another life. */
interface World {
  readonly sessions: SessionIdentity;
  readonly pid: number;
  readonly host: ReturnType<typeof alterableFacts>;
}

/** A seat whose program holds each of `held` writable, read through the host's facts as the daemon reads them. */
async function withSeatHolding(held: readonly string[], run: (world: World) => void): Promise<void> {
  await withAsyncHome(async (home) => {
    const paths = held.map((sessionId) =>
      writeRollout({ root: codexRoot(home), sessionId, cwd: home, startedAtMs: Date.now() }),
    );
    await using writer = await holdRollouts(paths, [], { environment: { [SCOPE_VARIABLE]: SCOPE } });
    const host = alterableFacts();
    const facts = takingAnHourEach(host);
    const observer = createProcessObserver({ facts, membership: createSessionMembership({ facts }) });
    const sessions = createTranscriptAdapter({
      processObserver: observer,
      homeDir: home,
      sessionBindings: createSessionBindingRepositoryMemory(),
      getDeclaration: () => ({ provider: "configured", workDir: home }),
      layoutOf: () => ({ format: "dayFolders", roots: [codexRoot(home)] }),
      getProcess: () => ({ ...writer.process, scope: SCOPE }),
      listSeatProcesses: () => [],
    });
    run({ sessions, pid: writer.process.pid, host });
  });
}

/** What the page sends: the selection token of the inspection it shows, and the session chosen, if any. */
function change(world: World, shown: SessionInspection, sessionId?: string): SessionInspection {
  const changed = world.sessions.bindSession(seatNamed(SEAT), {
    selection: shown.selection ?? "",
    sessionId,
  });
  if (!changed.ok) {
    throw new Error(`the change was refused: ${changed.reason}`);
  }
  return changed.result;
}

/** What a person is shown of an inspection that is the real one: its state, and whether the page may still change it. */
function shownOf(inspection: SessionInspection): {
  readonly state: SessionInspection["state"];
  readonly isChangeable: boolean;
} {
  return { state: inspection.state, isChangeable: inspection.selection !== null };
}

test("after Use selected session the inspection returned is the bound one, however long the host took", async () => {
  try {
    await withSeatHolding(["chosen", "other"], (world) => {
      const shown = world.sessions.inspectSession(seatNamed(SEAT));
      expect(shown.state).toBe("ambiguous");
      const bound = change(world, shown, "chosen");
      expect(shownOf(bound)).toEqual({ state: "bound", isChangeable: true });
      expect(bound.sessionId).toBe("chosen");
    });
  } finally {
    setSystemTime();
  }
});

test("after Clear saved selection the inspection returned is the real one: ambiguous while both are held, none when nothing is", async () => {
  try {
    await withSeatHolding(["chosen", "other"], (world) => {
      const bound = change(world, world.sessions.inspectSession(seatNamed(SEAT)), "chosen");
      const cleared = change(world, bound);
      expect(shownOf(cleared)).toEqual({ state: "ambiguous", isChangeable: true });
      expect(cleared.candidates.map((candidate) => candidate.sessionId)).toEqual(["chosen", "other"]);
    });
    await withSeatHolding([], (world) => {
      const cleared = change(world, world.sessions.inspectSession(seatNamed(SEAT)));
      expect(shownOf(cleared)).toEqual({ state: "none", isChangeable: true });
      expect(cleared.reason).toBe("no writable session file was observed");
    });
  } finally {
    setSystemTime();
  }
});

test("a seat's program that really became another process during the reading is unknown, and the change that follows is refused", async () => {
  try {
    await withSeatHolding(["chosen", "other"], (world) => {
      const shown = world.sessions.inspectSession(seatNamed(SEAT));
      const readsInOneInspection = world.host.readsOf(world.pid);
      // The process reads as one start through the reading and another at its last read, as a reused pid would.
      world.host.restart(world.pid, { afterReads: readsInOneInspection - 1 });
      const during = world.sessions.inspectSession(seatNamed(SEAT));
      expect(during.state).toBe("unknown");
      expect(during.selection).toBeNull();
      expect(during.reason).toBe("ownership or transcript root changed during session inspection");
      world.host.restart(world.pid, { afterReads: readsInOneInspection - 1 });
      const refused = world.sessions.bindSession(seatNamed(SEAT), { selection: shown.selection ?? "" });
      expect(refused.ok).toBe(false);
    });
  } finally {
    setSystemTime();
  }
});
