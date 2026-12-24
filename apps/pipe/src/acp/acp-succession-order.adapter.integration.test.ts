import { afterAll, expect, test } from "bun:test";
import { type CarriedWorld, inCarriedWorld, rowsOf, servingIn, taken } from "./_acp-carried-scene.ts";
import { isProcessRunning } from "./_acp-launch-witness-scene.ts";
import { endOwned, ownChild } from "./_acp-owned-processes.ts";
import { parseClaudeArgs } from "./acp-args.policy.ts";
import { parseAcpBridgeConfig } from "./acp-bridge-config.policy.ts";
import { provenanceOf, refusedSuccessionOf } from "./acp-carried-launches.policy.ts";
import type { FolderSession } from "./acp-carried-records.policy.ts";
import { type LauncherIdentity, launcherFlagsOf, launcherLifeOf } from "./acp-launcher-identity.policy.ts";
import { readLauncherIdentity } from "./acp-process-witnesses.adapter.ts";

/*
 * A start is decided on two things: what its own arguments say of the sessions before it, and what the host answers
 * for its launcher. Neither alone hands a session on, and neither read first lets the other go unread. Here a
 * translator's whole argument list is read by the readers a real one uses, under a launcher that is a real process
 * the host is asked about, in each order the two can be read in. A start refused in one order is refused in the
 * other: it takes no row, has no Stop to give, and says why in words that name no session and no process. So is a
 * start given a resume that names no session, with nothing after the flag or nothing in it, beside a clear's grant
 * that would stand alone: what was given and cannot be read is not what was left out. A start
 * that is rightly made takes the row, and its Stop ends that command and no other: another session's command runs
 * beside it throughout, in a folder of its own. What each case left running is asked of the system.
 */

afterAll(endOwned);

const ROW = "acp-task-00000000-0000-4000-8000-000000000001";
const OTHER_ROW = "acp-task-00000000-0000-4000-8000-000000000002";
const SESSION = "session-a";

type Started = Parameters<typeof provenanceOf>[0];

/** A launcher that is a real process, as a translator is told of one: its pid, and the start the host keeps for it. */
function realLauncher(): { readonly identity: LauncherIdentity; die(): Promise<void> } {
  const child = Bun.spawn(["sleep", "600"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  ownChild(child);
  const read = readLauncherIdentity(child.pid);
  if (read.kind !== "known") {
    throw new Error("the host did not answer for a process the test started");
  }
  return {
    identity: { pid: child.pid, start: read.value.start },
    // Killed and reaped: no process has its pid when this settles.
    die: async (): Promise<void> => {
      child.kill("SIGKILL");
      await child.exited;
    },
  };
}

/** Which of the two a start is decided on is read first. A real translator reads its arguments first. */
const ORDERS = [
  { order: "its arguments read before its launcher is checked", isLauncherFirst: false },
  { order: "its launcher checked before its arguments are read", isLauncherFirst: true },
];

/**
 * What a translator given `argv` is started with, by the readers a real one uses on its own (`acp-process.adapter.ts`,
 * `acp-process-witnesses.adapter.ts`) and the host's own answer for a launcher that is a real process. With the
 * launcher first, the host is asked of the process that really started it before any argument says which that is.
 */
function startedIn(isLauncherFirst: boolean, argv: readonly string[], launcher: LauncherIdentity): Started {
  let life: Started["life"];
  if (isLauncherFirst) {
    life = launcherLifeOf(launcher, readLauncherIdentity(launcher.pid));
  }
  const said = parseAcpBridgeConfig(argv);
  const { resume, sessionId } = parseClaudeArgs(said.restArgv);
  if (!isLauncherFirst && said.launcher !== undefined) {
    life = launcherLifeOf(said.launcher, readLauncherIdentity(said.launcher.pid));
  }
  return { resume, sessionId, argv: said.restArgv, said, life };
}

/** What Desktop gives `claude` to resume `SESSION`, and to begin a session in its place. */
const RESUMES: readonly string[] = ["--stands-in-for", "claude", "--resume", SESSION];
const BEGINS: readonly string[] = ["--stands-in-for", "claude", "--session-id", "session-n"];
const UNUSABLE = "empty, more than one way, or in no words that can be read";
const UNNAMED_RESUME = "it was told to resume a session and was given none that can be read";

/** A start as its launcher gives it: the flags it adds to its own word for itself, and what Desktop gave `claude`. */
interface Start {
  readonly label: string;
  readonly flags: readonly string[];
  readonly claude: readonly string[];
  /** The launcher has died by the time the translator starts. */
  readonly isOrphan?: boolean;
  readonly says: string | undefined;
}

const REFUSED: readonly Start[] = [
  // A launcher that contradicts itself hands nothing on, though the resume beside it names this very session.
  {
    label: "resumes the session and is given two other sessions to succeed",
    flags: ["--agy-succeeds=session-x", "--agy-succeeds=session-y"],
    claude: RESUMES,
    says: `its launcher gave --agy-succeeds ${UNUSABLE}`,
  },
  {
    label: "resumes the session and is given it and another to succeed",
    flags: ["--agy-succeeds=session-a", "--agy-succeeds=session-z"],
    claude: RESUMES,
    says: `its launcher gave --agy-succeeds ${UNUSABLE}`,
  },
  {
    label: "resumes the session and is given the session it succeeds empty",
    flags: ["--agy-succeeds="],
    claude: RESUMES,
    says: `its launcher gave --agy-succeeds ${UNUSABLE}`,
  },
  {
    label: "resumes the session and is given the session it succeeds bare",
    flags: ["--agy-succeeds"],
    claude: RESUMES,
    says: `its launcher gave --agy-succeeds ${UNUSABLE}`,
  },
  {
    label: "resumes the session under a launcher given a second, different way",
    flags: ["--agy-launcher=3131.48200001"],
    claude: RESUMES,
    says: `its launcher gave --agy-launcher ${UNUSABLE}`,
  },
  {
    label: "resumes the session and is told that it succeeds it too",
    flags: ["--agy-succeeds=session-a"],
    claude: RESUMES,
    says: "it was told both to resume a session and that it succeeds one",
  },
  // A resume that names no session was still given: the clear's grant beside it hands nothing on.
  {
    label: "is told it succeeds the session, and to resume one with nothing after the flag",
    flags: ["--agy-succeeds=session-a"],
    claude: [...BEGINS, "--resume"],
    says: UNNAMED_RESUME,
  },
  {
    label: "is told it succeeds the session, and to resume one given empty",
    flags: ["--agy-succeeds=session-a"],
    claude: [...BEGINS, "--resume="],
    says: UNNAMED_RESUME,
  },
  {
    label: "resumes the session under a launcher that died before it started",
    flags: [],
    claude: RESUMES,
    isOrphan: true,
    says: "the launcher it was told of is no such process any more",
  },
  {
    label: "is told it succeeds the session by a launcher that died before it started",
    flags: ["--agy-succeeds=session-a"],
    claude: BEGINS,
    isOrphan: true,
    says: "the launcher it was told of is no such process any more",
  },
];

/** A translator of `SESSION` under `launcher` with a command running, and another session's command beside it. */
async function servedBeside(
  world: CarriedWorld,
  launcher: LauncherIdentity,
): Promise<{ readonly dir: string; readonly shell: number; readonly bystander: number }> {
  const session: FolderSession = { id: SESSION, launcher };
  const { first, witness, shell } = await servingIn(world, { session, rowId: ROW });
  const beside = await servingIn(world, { session: { id: "session-z", launcher }, rowId: OTHER_ROW });
  first.witnesses.closeAll();
  beside.first.witnesses.closeAll();
  return { dir: witness.dir, shell: shell.pid, bystander: beside.shell.pid };
}

/** What an argument gives: a flag's value, nothing for a flag given bare, and the whole of any other argument. */
function givenBy(arg: string): string {
  if (!arg.startsWith("--")) {
    return arg;
  }
  const [, ...value] = arg.split("=");
  return value.join("=");
}

/** Whether what a start says of itself gives away nothing it was given: no session, no launcher, no argument. */
function isSilentOn(argv: readonly string[], reason: string | undefined): boolean {
  const given = argv.map(givenBy).filter((value) => value.length > 0);
  return given.every((value) => reason?.includes(value) !== true);
}

test.each(
  ORDERS.flatMap((by) => [
    {
      ...by,
      condition: "contradictory flags",
      isDead: false,
      starts: REFUSED.filter((start) => !start.isOrphan),
    },
    { ...by, condition: "a dead launcher", isDead: true, starts: REFUSED.filter((start) => start.isOrphan) },
  ]),
)(
  "with $order, $condition leaves the command for a verified resume",
  async ({ isLauncherFirst, isDead, starts }) => {
    await inCarriedWorld(async (world) => {
      const launcher = realLauncher();
      const left = await servedBeside(world, launcher.identity);
      const before = await Bun.file(`${left.dir}/owner.json`).text();
      // Each refused translator sees the same two live commands. Check ownership and both processes
      // after every attempt, before the next start can obscure a bad takeover.
      if (isDead) {
        await launcher.die();
      }
      for (const { label, flags, claude, says } of starts) {
        const argv = [...launcherFlagsOf({ launcher: launcher.identity }), ...flags, ...claude];
        const started = startedIn(isLauncherFirst, argv, launcher.identity);
        // What its log says of it, in one line; and nothing it was given is in that line.
        expect(refusedSuccessionOf(started), label).toBe(says);
        expect(isSilentOn(argv, says), label).toBe(true);
        const { session, asked } = provenanceOf(started);
        const other = world.translator({ session });
        await other.witnesses.takeOver(asked).swept;
        await other.witnesses.takeOver(asked).swept;
        expect(rowsOf(other), label).toEqual([]);
        expect(await other.witnesses.carried.stop(ROW), label).toBeUndefined();
        expect(other.witnesses.carried.watch(ROW), label).toBeUndefined();
        expect(await Bun.file(`${left.dir}/owner.json`).text(), label).toBe(before);
        expect(
          [left.shell, left.bystander].map((pid) => isProcessRunning(pid)),
          label,
        ).toEqual([true, true]);
      }
      // Desktop started again: the session resumed once, under a launcher the host answers for, read the same way.
      const again = realLauncher();
      const rightly = [...launcherFlagsOf({ launcher: again.identity }), ...RESUMES];
      const entitled = startedIn(isLauncherFirst, rightly, again.identity);
      expect(refusedSuccessionOf(entitled)).toBeUndefined();
      const next = world.translator({ session: provenanceOf(entitled).session });
      await taken(next, provenanceOf(entitled).asked, ROW);
      expect(rowsOf(next)).toEqual([ROW]);
      expect(await next.witnesses.carried.stop(ROW)).toEqual({ outcome: "stopped" });
      expect([left.shell, left.bystander].map((pid) => isProcessRunning(pid))).toEqual([false, true]);
    });
  },
);

const GRANTED: readonly Start[] = [
  { label: "resumes the session", flags: [], claude: RESUMES, says: undefined },
  {
    label: "begins a session its launcher says succeeds the session",
    flags: ["--agy-succeeds=session-a"],
    claude: BEGINS,
    says: undefined,
  },
];

test.each(GRANTED.flatMap((start) => ORDERS.map((by) => ({ ...start, ...by }))))(
  "a translator that $label under the session's own launcher, $order, takes its row and stops that command alone",
  async ({ flags, claude, says, isLauncherFirst }) => {
    await inCarriedWorld(async (world) => {
      const launcher = realLauncher();
      const left = await servedBeside(world, launcher.identity);
      const argv = [...launcherFlagsOf({ launcher: launcher.identity }), ...flags, ...claude];
      const started = startedIn(isLauncherFirst, argv, launcher.identity);
      expect(refusedSuccessionOf(started)).toBe(says);
      const next = world.translator({ session: provenanceOf(started).session });
      await taken(next, provenanceOf(started).asked, ROW);
      expect(rowsOf(next)).toEqual([ROW]);
      expect(await next.witnesses.carried.stateOf(ROW)).toEqual({ kind: "restored" });
      expect(await next.witnesses.carried.stop(ROW)).toEqual({ outcome: "stopped" });
      expect([left.shell, left.bystander].map((pid) => isProcessRunning(pid))).toEqual([false, true]);
    });
  },
);
