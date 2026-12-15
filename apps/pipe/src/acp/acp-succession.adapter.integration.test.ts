import { afterAll, expect, test } from "bun:test";
import { LAUNCHER, OTHER_LAUNCHER } from "./_acp-carried-fixtures.ts";
import { inCarriedWorld, ownerIn, rowsOf, servingIn, taken } from "./_acp-carried-scene.ts";
import { isProcessRunning } from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import { provenanceOf } from "./acp-carried-launches.policy.ts";
import type { FolderSession } from "./acp-carried-records.policy.ts";

/*
 * What a translator takes of a session before it, by what it was started with, between real translators with real
 * witnesses, records, leases and shells (`_acp-carried-scene.ts`). Taking a folder is taking its rows and the right
 * to stop their commands, so each start here is one a translator can really be given, read as a translator reads its
 * own (`provenanceOf`): the folder goes to one whose launcher the host answered for and that was told one thing of
 * the session, and to no other. What each case left running is asked of the system.
 */

afterAll(endOwned);

const ROW = "acp-task-00000000-0000-4000-8000-000000000001";
const SESSION: FolderSession = { id: "session-a", launcher: LAUNCHER };
/** The arguments of a plain resume of `SESSION`. */
const RESUME_ARGV = ["--resume", "session-a"];

type Started = Parameters<typeof provenanceOf>[0];

/** A resume of `SESSION` by Desktop started again: another launcher, which the host answers for. */
const RESUMED_ELSEWHERE: Started = {
  resume: SESSION.id,
  sessionId: undefined,
  argv: RESUME_ARGV,
  said: { launcher: OTHER_LAUNCHER },
  life: "alive",
};

test("a translator that resumes the session under another launcher the host answers for takes its row, and its Stop ends the command", async () => {
  await inCarriedWorld(async (world) => {
    const { first, witness, shell } = await servingIn(world, { session: SESSION, rowId: ROW });
    first.witnesses.closeAll();
    const { session, asked } = provenanceOf(RESUMED_ELSEWHERE);
    const next = world.translator({ session });
    await taken(next, asked, ROW);
    expect(rowsOf(next)).toEqual([ROW]);
    expect((await ownerIn(witness))?.session).toEqual({ id: SESSION.id, launcher: OTHER_LAUNCHER });
    expect(await next.witnesses.carried.stateOf(ROW)).toEqual({ kind: "restored" });
    expect(await next.witnesses.carried.stop(ROW)).toEqual({ outcome: "stopped" });
    expect(isProcessRunning(shell.pid)).toBe(false);
  });
});

test.each<{ readonly label: string; readonly started: Started }>([
  {
    label: "resumes the session with nothing said by any launcher",
    started: { ...RESUMED_ELSEWHERE, said: {}, life: undefined },
  },
  {
    label: "resumes the session under a launcher the host did not answer for",
    started: { ...RESUMED_ELSEWHERE, said: { launcher: LAUNCHER }, life: "unread" },
  },
  {
    label: "resumes the session under a launcher that is no such process any more",
    started: { ...RESUMED_ELSEWHERE, said: { launcher: LAUNCHER }, life: "gone" },
  },
  {
    label: "forks from the session, and is told by the session's own launcher that it succeeds it",
    started: {
      resume: SESSION.id,
      sessionId: "session-f",
      argv: [...RESUME_ARGV, "--fork-session", "--session-id", "session-f"],
      said: { launcher: LAUNCHER, succeeds: SESSION.id },
      life: "alive",
    },
  },
  {
    label: "resumes two different sessions, this one the last named",
    started: {
      resume: SESSION.id,
      sessionId: undefined,
      argv: ["--resume=session-z", "--resume=session-a"],
      said: { launcher: LAUNCHER },
      life: "alive",
    },
  },
  {
    label: "resumes two different sessions, this one the first named",
    started: {
      resume: "session-z",
      sessionId: undefined,
      argv: ["--resume=session-a", "--resume=session-z"],
      said: { launcher: LAUNCHER },
      life: "alive",
    },
  },
])(
  "a translator that $label takes no row and stops nothing: the folder stays as it was, for one that may take it",
  async ({ started }) => {
    await inCarriedWorld(async (world) => {
      const { first, witness, shell } = await servingIn(world, { session: SESSION, rowId: ROW });
      first.witnesses.closeAll();
      const before = await Bun.file(`${witness.dir}/owner.json`).text();
      const { session, asked } = provenanceOf(started);
      const other = world.translator({ session });
      // Asked twice: a lease just given back may be refused once, and what is tested is the second answer too.
      await other.witnesses.takeOver(asked).swept;
      await other.witnesses.takeOver(asked).swept;
      expect(rowsOf(other)).toEqual([]);
      expect(await other.witnesses.carried.stateOf(ROW)).toBeUndefined();
      expect(await other.witnesses.carried.stop(ROW)).toBeUndefined();
      expect(other.witnesses.carried.watch(ROW)).toBeUndefined();
      expect(await other.witnesses.carried.whereIs(ROW)).toBe("elsewhere");
      expect(await Bun.file(`${witness.dir}/owner.json`).text()).toBe(before);
      expect(isProcessRunning(shell.pid)).toBe(true);
      // The folder was there to take all along: a translator started as one may be takes it, the command still running.
      const entitled = provenanceOf(RESUMED_ELSEWHERE);
      const next = world.translator({ session: entitled.session });
      await taken(next, entitled.asked, ROW);
      expect(await next.witnesses.carried.stateOf(ROW)).toEqual({ kind: "restored" });
      expect(isProcessRunning(shell.pid)).toBe(true);
    });
  },
);
