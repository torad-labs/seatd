import { expect, setSystemTime, test } from "bun:test";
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
import { takingAnHourEach } from "./_slow-host-reads.ts";

/*
 * The inspection a person is shown right after the daemon's own change (26-session-identity.md): Use selected session
 * and Clear saved selection each answer with a new reading of the seat, and that reading is the real one however long
 * the host took to answer. A reading once stopped at a 50 ms deadline, so on a busy host the page showed "unknown"
 * after a change that had been made, and a browser journey waited for the real state until it timed out. Here every
 * read of the host takes an hour on the test's clock, with the processes standing still.
 */

const SEAT = "writer";
const SCOPE = `seatd-spawn-${SEAT}-${crypto.randomUUID()}.scope`;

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

/** The inspection of the seat as a person who reloaded the page would be shown it. */
function freshOf(world: World): SessionInspection {
  return world.sessions.inspectSession(seatNamed(SEAT));
}

function candidateIds(inspection: SessionInspection): readonly string[] {
  return inspection.candidates.map((candidate) => candidate.sessionId);
}

test("after Use selected session the inspection returned is the bound one, however long the host took", async () => {
  try {
    await withSeatHolding(["chosen", "other"], (world) => {
      const shown = freshOf(world);
      expect(shown.state).toBe("ambiguous");
      const bound = change(world, shown, "chosen");
      expect(bound.state).toBe("bound");
      expect(bound.reason).toBe("explicit live session binding");
      expect(bound.sessionId).toBe("chosen");
      expect(candidateIds(bound)).toEqual(["chosen", "other"]);
      // What the change answers is what the seat shows now, so the page and a reload agree.
      expect(bound).toEqual(freshOf(world));
    });
  } finally {
    setSystemTime();
  }
});

test("after Clear saved selection the inspection returned is the real one: ambiguous while both are held, none when nothing is", async () => {
  try {
    await withSeatHolding(["chosen", "other"], (world) => {
      const bound = change(world, freshOf(world), "chosen");
      const cleared = change(world, bound);
      expect(cleared.state).toBe("ambiguous");
      expect(cleared.reason).toBe("several writable session files belong to this seat");
      expect(cleared.sessionId).toBeNull();
      expect(candidateIds(cleared)).toEqual(["chosen", "other"]);
      expect(cleared.selection).not.toBe(bound.selection);
      expect(cleared).toEqual(freshOf(world));
    });
    await withSeatHolding([], (world) => {
      const cleared = change(world, freshOf(world));
      expect(cleared.state).toBe("none");
      expect(cleared.reason).toBe("no writable session file was observed");
      expect(cleared.sessionId).toBeNull();
      expect(cleared.candidates).toEqual([]);
      expect(cleared).toEqual(freshOf(world));
    });
  } finally {
    setSystemTime();
  }
});

test("a seat's program that really became another process during the reading is unknown, and the change that follows is refused", async () => {
  try {
    await withSeatHolding(["chosen", "other"], (world) => {
      const shown = freshOf(world);
      const readsInOneInspection = world.host.readsOf(world.pid);
      // The process reads as one start through the reading and another at its last read, as a reused pid would.
      world.host.restart(world.pid, { afterReads: readsInOneInspection - 1 });
      const during = freshOf(world);
      expect(during.state).toBe("unknown");
      expect(during.selection).toBeNull();
      expect(during.reason).toBe("ownership or transcript root changed during session inspection");
      world.host.restart(world.pid, { afterReads: readsInOneInspection - 1 });
      const refused = world.sessions.bindSession(seatNamed(SEAT), { selection: shown.selection ?? "" });
      expect(refused).toEqual({
        ok: false,
        reason: "session selection is stale or incomplete; inspect the live seat again",
      });
    });
  } finally {
    setSystemTime();
  }
});
