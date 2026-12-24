import { afterAll, expect, test } from "bun:test";
import { LAUNCHER, OTHER_LAUNCHER } from "./_acp-carried-fixtures.ts";
import { inCarriedWorld, ownerIn, rowsOf, servingIn, taken } from "./_acp-carried-scene.ts";
import { isProcessRunning } from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import { parseClaudeArgs } from "./acp-args.policy.ts";
import { parseAcpBridgeConfig } from "./acp-bridge-config.policy.ts";
import { provenanceOf, refusedSuccessionOf } from "./acp-carried-launches.policy.ts";
import type { FolderSession } from "./acp-carried-records.policy.ts";
import { launcherFlagsOf } from "./acp-launcher-identity.policy.ts";

/*
 * What a translator takes of a session before it, by what it was started with, between real translators with real
 * witnesses, records, leases and shells (`_acp-carried-scene.ts`). Taking a folder is taking its rows and the right
 * to stop their commands, so each start here is one a translator can really be given, read as a translator reads its
 * own (`provenanceOf`): the folder goes to one whose launcher the host answered for and that was told one thing of
 * the session, and to no other. What each case left running is asked of the system.
 *
 * Every start that is refused what it was told of says why, in the one line its log has of it
 * (`refusedSuccessionOf`); a fork that was told of nothing says nothing. The same starts read from a translator's
 * whole argument list in each order, under a launcher that is a real process, are
 * `acp-succession-order.adapter.integration.test.ts`.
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

/**
 * What a translator given `flags` by the session's own launcher, beside a resume of `SESSION`, is started with: read
 * from its whole argument list by the readers a real one uses on its own (`acp-process.adapter.ts`).
 */
function startedBy(flags: readonly string[]): Started {
  const said = parseAcpBridgeConfig([...launcherFlagsOf({ launcher: LAUNCHER }), ...flags, ...RESUME_ARGV]);
  const { resume, sessionId } = parseClaudeArgs(said.restArgv);
  return { resume, sessionId, argv: said.restArgv, said, life: "alive" };
}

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

const REFUSED: readonly {
  readonly label: string;
  readonly started: Started;
  readonly says: string | undefined;
}[] = [
  {
    label: "resumes the session with nothing said by any launcher",
    started: { ...RESUMED_ELSEWHERE, said: {}, life: undefined },
    says: "no launcher said which process it is",
  },
  {
    label: "resumes the session under a launcher the host did not answer for",
    started: { ...RESUMED_ELSEWHERE, said: { launcher: LAUNCHER }, life: "unread" },
    says: "the host did not answer for the launcher it was told of",
  },
  {
    label: "resumes the session under a launcher that is no such process any more",
    started: { ...RESUMED_ELSEWHERE, said: { launcher: LAUNCHER }, life: "gone" },
    says: "the launcher it was told of is no such process any more",
  },
  {
    // A fork told of nothing begins a session of its own, which is what was asked: it has nothing to say.
    label: "forks from the session, with nothing said of a session it succeeds",
    started: {
      resume: SESSION.id,
      sessionId: "session-f",
      argv: [...RESUME_ARGV, "--fork-session", "--session-id", "session-f"],
      said: { launcher: LAUNCHER },
      life: "alive",
    },
    says: undefined,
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
    says: "it forks a session and was told it succeeds one",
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
    says: "it was told to resume more than one session",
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
    says: "it was told to resume more than one session",
  },
  // A launcher that contradicts itself hands nothing on, though the resume beside it names this very session.
  {
    label: "resumes the session and is given two other sessions to succeed, as its own arguments are read",
    started: startedBy(["--agy-succeeds=session-x", "--agy-succeeds=session-y"]),
    says: "its launcher gave --agy-succeeds empty, more than one way, or in no words that can be read",
  },
];

test("unentitled translators cannot inspect or signal a row, and leave it available to its verified successor", async () => {
  await inCarriedWorld(async (world) => {
    const { first, witness, shell } = await servingIn(world, { session: SESSION, rowId: ROW });
    first.witnesses.closeAll();
    const before = await Bun.file(`${witness.dir}/owner.json`).text();
    for (const { label, started, says } of REFUSED) {
      // What its log says of it, in the one line a start that takes nothing over writes.
      expect(refusedSuccessionOf(started), label).toBe(says);
      const { session, asked } = provenanceOf(started);
      const other = world.translator({ session });
      // Asked twice: a lease just given back may be refused once, and what is tested is the second answer too.
      await other.witnesses.takeOver(asked).swept;
      await other.witnesses.takeOver(asked).swept;
      expect(rowsOf(other), label).toEqual([]);
      expect(await other.witnesses.carried.stateOf(ROW), label).toBeUndefined();
      expect(await other.witnesses.carried.stop(ROW), label).toBeUndefined();
      expect(other.witnesses.carried.watch(ROW), label).toBeUndefined();
      expect(await other.witnesses.carried.whereIs(ROW), label).toBe("elsewhere");
      expect(await Bun.file(`${witness.dir}/owner.json`).text(), label).toBe(before);
      expect(isProcessRunning(shell.pid), label).toBe(true);
    }
    // The folder was there to take all along: a translator started as one may be takes it, the command still running.
    const entitled = provenanceOf(RESUMED_ELSEWHERE);
    const next = world.translator({ session: entitled.session });
    await taken(next, entitled.asked, ROW);
    expect(await next.witnesses.carried.stateOf(ROW)).toEqual({ kind: "restored" });
    expect(isProcessRunning(shell.pid)).toBe(true);
  });
});
