import { afterAll, expect, test } from "bun:test";
import { LAUNCHER, NO_ONE, OTHER_LAUNCHER } from "./_acp-carried-fixtures.ts";
import { inCarriedWorld, ownerIn, rowsOf, servingIn, taken } from "./_acp-carried-scene.ts";
import { isProcessRunning } from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import { type AskedSession, provenanceOf } from "./acp-carried-launches.policy.ts";
import type { FolderSession } from "./acp-carried-records.policy.ts";

/*
 * Whose a launch witness's folder becomes when its session goes on in another translator, between real translators
 * with real witnesses, records, leases and shells (`_acp-carried-scene.ts`). A session goes on by a resume of that
 * very session, under whatever launcher the host answered for, or by a clear the launcher that ran it says it made.
 * Everything else a translator can be started with takes nothing and leaves the folder exactly as it was: a resume
 * under no launcher that was checked (`acp-succession.adapter.integration.test.ts`) among them. Desktop's id for the
 * session, which every process under the session inherits, is not something a translator is started with here at
 * all. What each case left running is asked of the system.
 */

afterAll(endOwned);

const ROW = "acp-task-00000000-0000-4000-8000-000000000001";
const OTHER_ROW = "acp-task-00000000-0000-4000-8000-000000000002";
const SESSION: FolderSession = { id: "session-a", launcher: LAUNCHER };
/** The session a clear begins: another id of its own, under the same launcher. */
const CLEARED: FolderSession = { id: "session-b", launcher: LAUNCHER };
const UNRELATED: FolderSession = { id: "session-z", launcher: OTHER_LAUNCHER };
const RESUMES: AskedSession = { ...NO_ONE, resumeId: SESSION.id, launcher: LAUNCHER };
/** What the launcher of `SESSION` tells the translator it begins in its place at a clear. */
const CLEARS: AskedSession = { ...NO_ONE, succeeds: SESSION.id, launcher: LAUNCHER };
const SWEEPS: AskedSession = { ...NO_ONE, resumeId: UNRELATED.id, launcher: OTHER_LAUNCHER };
/** What a translator started with `--resume session-a --fork-session` stands as: it runs a session of its own. */
const FORKED = provenanceOf({
  resume: SESSION.id,
  sessionId: "session-f",
  argv: ["--resume", "session-a", "--fork-session"],
  said: { launcher: LAUNCHER },
  life: "alive",
});
const FORKS: AskedSession = FORKED.asked;

/** A translator of `SESSION` with one command running on a connection of its own. */
function serving(world: Parameters<typeof servingIn>[0]): ReturnType<typeof servingIn> {
  return servingIn(world, { session: SESSION, rowId: ROW });
}

test("a translator that ends lets go of the folders it keeps, and the one its launcher began in its place at a clear takes them: the same row, its command verified", async () => {
  await inCarriedWorld(async (world) => {
    const { first, witness, shell } = await serving(world);
    first.witnesses.closeAll();
    const next = world.translator({ session: CLEARED });
    await taken(next, CLEARS, ROW);
    expect(rowsOf(next)).toEqual([ROW]);
    expect(await next.witnesses.carried.stateOf(ROW)).toEqual({ kind: "restored" });
    expect(next.lines).toEqual([expect.stringContaining("took over the commands of connection")]);
    // The folder is of the session its new holder runs; the connection it was made for is unchanged.
    const owner = await ownerIn(witness);
    expect(owner?.session).toEqual(CLEARED);
    expect(owner?.generation).toBe(witness.generation);
    // Taking over again finds nothing more to take.
    await next.witnesses.takeOver(CLEARS).taken;
    expect(rowsOf(next)).toEqual([ROW]);
    // What the translator that let go still has in hand reaches nothing of the folder now.
    witness.noteRowEnded?.(ROW);
    witness.close();
    first.witnesses.carried.forget(ROW);
    expect(await first.witnesses.carried.stop(ROW)).toBeUndefined();
    expect(await Bun.file(`${witness.dir}/rows/${ROW}.json`).exists()).toBe(true);
    expect(rowsOf(next)).toEqual([ROW]);
    expect(isProcessRunning(shell.pid)).toBe(true);
  });
});

test("a session goes on through a resume under another launcher and then a clear under that one, the folder's session moving on each time", async () => {
  await inCarriedWorld(async (world) => {
    const { first, witness, shell } = await serving(world);
    first.witnesses.closeAll();
    // Desktop was started again: the same session, resumed, under a launcher of its own.
    const resumedSession = { id: SESSION.id, launcher: OTHER_LAUNCHER };
    const resumed = world.translator({ session: resumedSession });
    await taken(resumed, { ...RESUMES, launcher: OTHER_LAUNCHER }, ROW);
    expect((await ownerIn(witness))?.session).toEqual(resumedSession);
    resumed.witnesses.closeAll();
    // A clear under the first launcher is not that launcher's to hand on any more: the session moved on from it.
    const stale = world.translator({ session: CLEARED });
    await stale.witnesses.takeOver(CLEARS).swept;
    expect(rowsOf(stale)).toEqual([]);
    expect((await ownerIn(witness))?.session).toEqual(resumedSession);
    // The launcher that runs the session now clears it.
    const clearedSession = { id: "session-c", launcher: OTHER_LAUNCHER };
    const cleared = world.translator({ session: clearedSession });
    await taken(cleared, { ...NO_ONE, succeeds: SESSION.id, launcher: OTHER_LAUNCHER }, ROW);
    const owner = await ownerIn(witness);
    expect(owner?.session).toEqual(clearedSession);
    // Where and for which connection its launches were recorded never moved.
    expect(owner?.generation).toBe(witness.generation);
    expect(await cleared.witnesses.carried.stateOf(ROW)).toEqual({ kind: "restored" });
    expect(isProcessRunning(shell.pid)).toBe(true);
  });
});

interface Claim {
  readonly label: string;
  readonly asked: AskedSession;
  /** The folder's holder still runs and has not let go of it. */
  readonly isHeld?: boolean;
}

const UNENTITLED: readonly Claim[] = [
  { label: "its holder still runs and has not let it go", asked: RESUMES, isHeld: true },
  { label: "it is another session's", asked: SWEEPS },
  // As a translator nested in the session is started: with all of its environment, and nothing said by a launcher.
  { label: "the translator was told nothing by any launcher", asked: NO_ONE },
  {
    label: "the translator runs under its launcher but neither resumes nor succeeds it",
    asked: { ...NO_ONE, launcher: LAUNCHER },
  },
  { label: "the translator forked from its session, which resumes nothing", asked: FORKS },
  {
    label: "the translator resumes its session under no launcher that was checked",
    asked: { ...RESUMES, launcher: undefined },
  },
  {
    label: "another launcher says its translator succeeds it",
    asked: { ...CLEARS, launcher: OTHER_LAUNCHER },
  },
  {
    label: "a launcher that could not be checked says its translator succeeds it",
    asked: { ...CLEARS, launcher: undefined },
  },
  {
    label: "the translator was told it both resumes it and succeeds it",
    asked: { ...CLEARS, resumeId: SESSION.id },
  },
];

test("a translator with no claim to the session, a conflicting one, or one its holder has not let go of, leaves the command held elsewhere and the owner record intact", async () => {
  await inCarriedWorld(async (world) => {
    const { first, witness, shell } = await serving(world);
    for (const { label, asked, isHeld } of UNENTITLED) {
      if (isHeld !== true) {
        first.witnesses.closeAll();
      }
      const before = await Bun.file(`${witness.dir}/owner.json`).text();
      const other = world.translator({ session: UNRELATED });
      await other.witnesses.takeOver(asked).swept;
      expect(rowsOf(other), label).toEqual([]);
      expect(await other.witnesses.carried.stop(ROW), label).toBeUndefined();
      expect(await other.witnesses.carried.whereIs(ROW), label).toBe("elsewhere");
      expect(await other.witnesses.carried.whereIs(OTHER_ROW), label).toBe("absent");
      expect(await Bun.file(`${witness.dir}/owner.json`).text(), label).toBe(before);
      expect(isProcessRunning(shell.pid), label).toBe(true);
    }
  });
});

test("a fork's folder is its own session's: the session it forked from does not take it by resuming, and the fork's own session does", async () => {
  // What the fork records of itself names the session it runs, and nothing of the one it forked from.
  expect(FORKED.session).toEqual({ id: "session-f", launcher: LAUNCHER });
  await inCarriedWorld(async (world) => {
    const { first, witness, shell } = await servingIn(world, { session: FORKED.session, rowId: ROW });
    first.witnesses.closeAll();
    const before = await Bun.file(`${witness.dir}/owner.json`).text();
    // The session forked from is resumed, under the same launcher.
    const parent = world.translator({ session: SESSION });
    await parent.witnesses.takeOver({ ...RESUMES, launcher: LAUNCHER }).swept;
    expect(rowsOf(parent)).toEqual([]);
    expect(await parent.witnesses.carried.stop(ROW)).toBeUndefined();
    expect(await parent.witnesses.carried.whereIs(ROW)).toBe("elsewhere");
    expect(await Bun.file(`${witness.dir}/owner.json`).text()).toBe(before);
    expect(isProcessRunning(shell.pid)).toBe(true);
    parent.witnesses.closeAll();
    // The fork's own session, resumed, is the one that goes on in its folder.
    const resumed = world.translator({ session: FORKED.session });
    await taken(resumed, { ...NO_ONE, resumeId: "session-f", launcher: LAUNCHER }, ROW);
    expect(rowsOf(resumed)).toEqual([ROW]);
    expect(isProcessRunning(shell.pid)).toBe(true);
  });
});
