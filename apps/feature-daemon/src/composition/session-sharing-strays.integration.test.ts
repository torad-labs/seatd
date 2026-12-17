import { expect, test } from "bun:test";
import { SCOPE_VARIABLE } from "@seatd/host/scope-variables";
import { createSessionMembership } from "@seatd/host/session-membership";
import { alterableFacts } from "#adapters/transcripts/_process-scope-fixtures.ts";
import { seatNamed, withAsyncHome } from "#adapters/transcripts/_transcript-locator-fixtures.ts";
import { codexRoot, holdRollouts, writeRollout } from "#adapters/transcripts/_transcript-rollouts.ts";
import { createProcessObserver } from "#adapters/transcripts/process-observation.adapter.ts";
import { createTranscriptAdapter } from "#adapters/transcripts/transcript.adapter.ts";
import { createSessionBindingRepositoryMemory } from "#features/sessions/session-binding.repository.memory.ts";

/*
 * Whether another seat shares a session, on a host where a process can leave its seat (26-session-identity.md, "Where
 * a process can leave its seat"): real processes and their descriptors, read through the host's own facts, with session
 * membership's evidence over them, which is what macOS composes and which holds no macOS code, so these run on Linux
 * too. Each seat's processes carry its placement variable as the daemon's launch gives it.
 */

/** Who else runs beside the seat that writes both sessions. */
type Beside = "rival only" | "stray" | "unreadable stray" | "hidden outsider";

/**
 * A scope id of the daemon's own shape that no other process carries. These tests run at once in one runner, so the
 * runner's pid and the millisecond they start in are shared, and a stray of another test's rival would be this one's.
 */
function scopeNamed(seat: string): string {
  return `seatd-spawn-${seat}-${crypto.randomUUID()}.scope`;
}

/**
 * The process beside the two seats, holding `held`: none for the rival alone, a process carrying the rival's
 * placement (a stray), or one carrying none (the outsider).
 */
async function holdBeside(request: {
  readonly beside: Beside;
  readonly held: string;
  readonly placement: { readonly environment: Record<string, string> };
}): Promise<Awaited<ReturnType<typeof holdRollouts>> | undefined> {
  if (request.beside === "rival only") {
    return undefined;
  }
  if (request.beside === "hidden outsider") {
    return await holdRollouts([request.held]);
  }
  return await holdRollouts([request.held], [], request.placement);
}

/** Whether the writer seat can bind each of its two sessions, with `beside` running too. */
interface Bindable {
  readonly canBindChosen: boolean;
  readonly canBindOther: boolean;
}

async function bindableBeside(beside: Beside): Promise<Bindable> {
  let answer: Bindable = { canBindChosen: false, canBindOther: false };
  await withAsyncHome(async (home) => {
    const write = (sessionId: string): string =>
      writeRollout({ root: codexRoot(home), sessionId, cwd: home, startedAtMs: Date.now() });
    const chosen = write("chosen");
    const other = write("other");
    const scopes = { writer: scopeNamed("writer"), rival: scopeNamed("rival") };
    const placed = (scope: string): { readonly environment: Record<string, string> } => ({
      environment: { [SCOPE_VARIABLE]: scope },
    });
    await using writer = await holdRollouts([chosen, other], [], placed(scopes.writer));
    await using rival = await holdRollouts([], [], placed(scopes.rival));
    // A stray carries the rival's placement, started outside the rival's tree and terminal as one that left it is.
    // The outsider stands in no seat's tree, and the host will not show its environment, as macOS hides an Apple
    // binary's.
    await using besides = await holdBeside({ beside, held: chosen, placement: placed(scopes.rival) });
    const facts = alterableFacts();
    if (besides !== undefined && beside === "hidden outsider") {
      facts.refuse(besides.process.pid, "environment");
    }
    if (besides !== undefined && beside === "unreadable stray") {
      facts.refuse(besides.process.pid, "openFiles");
    }
    const observer = createProcessObserver({ facts, membership: createSessionMembership({ facts }) });
    const seat = seatNamed("writer");
    // Each choice is made by a daemon of its own, so the first binding does not stand in the second's way.
    const canBind = (sessionId: string): boolean => {
      const adapter = createTranscriptAdapter({
        processObserver: observer,
        homeDir: home,
        sessionBindings: createSessionBindingRepositoryMemory(),
        getDeclaration: () => ({ provider: "configured", workDir: home }),
        layoutOf: () => ({ format: "dayFolders", roots: [codexRoot(home)] }),
        getProcess: () => ({ ...writer.process, scope: scopes.writer }),
        listSeatProcesses: () => [
          {
            seat: seatNamed("rival"),
            process: { ...rival.process, scope: scopes.rival },
            isRunning: true,
            place: undefined,
          },
        ],
      });
      const inspected = adapter.inspectSession(seat);
      return adapter.bindSession(seat, { selection: inspected.selection ?? "", sessionId }).ok;
    };
    answer = { canBindChosen: canBind("chosen"), canBindOther: canBind("other") };
  });
  return answer;
}

test("a rival seat whose processes stand in its tree, and none of whose placement strays, leaves both sessions bindable", async () => {
  expect(await bindableBeside("rival only")).toEqual({ canBindChosen: true, canBindOther: true });
});

test("a process carrying the rival's placement outside its tree shares the session it holds, and only that one", async () => {
  expect(await bindableBeside("stray")).toEqual({ canBindChosen: false, canBindOther: true });
});

test("a stray of the rival whose descriptors cannot be read leaves no session provably the seat's alone", async () => {
  expect(await bindableBeside("unreadable stray")).toEqual({ canBindChosen: false, canBindOther: false });
});

test("a process in no seat's tree whose environment is hidden is no seat's, as it is to a seat's stop", async () => {
  expect(await bindableBeside("hidden outsider")).toEqual({ canBindChosen: true, canBindOther: true });
});
