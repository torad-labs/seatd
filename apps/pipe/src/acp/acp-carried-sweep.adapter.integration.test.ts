import { afterAll, expect, test } from "bun:test";
import { replacePrivateFileSync } from "../adapters/host-files/replace-file.adapter.ts";
import { LAUNCHER, NO_ONE, OTHER_LAUNCHER } from "./_acp-carried-fixtures.ts";
import {
  type CarriedWorld,
  inCarriedWorld,
  namesUnder,
  type Translator,
  taken,
} from "./_acp-carried-scene.ts";
import { isProcessRunning } from "./_acp-launch-witness-scene.ts";
import { endOwned, waitFor } from "./_acp-owned-processes.ts";
import type { AskedSession } from "./acp-carried-launches.policy.ts";
import type { FolderSession } from "./acp-carried-records.policy.ts";
import type { LaunchWitness } from "./acp-launch-witness.adapter.ts";

/*
 * When a launch witness's folder nobody holds is removed, with its real parts: the witnesses, the hook, the shims,
 * the records, the host's own lease and process reads, and real shells. A folder is removed only with its lease in
 * hand, only when every command it records is verified gone, and only when its records were read whole: a record
 * that could not be read keeps the folder, as a command still running does. Folders that are nobody's to remove
 * never keep another from being looked at.
 */

afterAll(endOwned);

const ROW = "acp-task-00000000-0000-4000-8000-000000000001";
const OTHER_ROW = "acp-task-00000000-0000-4000-8000-000000000002";
const SESSION: FolderSession = { id: "session-a", launcher: LAUNCHER };
const UNRELATED: FolderSession = { id: "session-z", launcher: OTHER_LAUNCHER };
/** It resumes the session, started by a launcher the host answered for: a resume under none takes nothing. */
const RESUMES: AskedSession = { ...NO_ONE, resumeId: SESSION.id, launcher: LAUNCHER };
const SWEEPS: AskedSession = { ...NO_ONE, resumeId: UNRELATED.id, launcher: OTHER_LAUNCHER };
/** More folders than one start sweeps (`FOLDERS_SWEPT`). */
const MANY = 70;
/** How many digits end a row's id. */
const ROW_DIGITS = 12;
/** One byte more than a record of the folder can be. */
const TOO_LARGE = 4097;

function rowsOf(translator: Translator): readonly string[] {
  return translator.witnesses.carried.rows().map((row) => row.rowId);
}

/** The name of a witness's folder under the world's root of folders. */
function nameOf(world: CarriedWorld, witness: LaunchWitness): string {
  return witness.dir.slice(world.folders.length + 1);
}

function run(argv: readonly string[]): void {
  const made = Bun.spawnSync([...argv], { stdout: "ignore", stderr: "pipe" });
  if (made.exitCode !== 0) {
    throw new Error(`${argv.join(" ")}: ${made.stderr.toString().trim()}`);
  }
}

/** Waits until a sweep of `sweeper`'s has removed the folder, starting one again until it has. */
async function sweptAway(
  sweeper: Translator,
  witness: LaunchWitness,
  label = "the folder swept",
): Promise<void> {
  await waitFor(
    async (): Promise<boolean> => {
      await sweeper.witnesses.takeOver(SWEEPS).swept;
      return !(await Bun.file(`${witness.dir}/owner.json`).exists());
    },
    label,
    (): boolean => false,
  );
}

test("a folder nobody holds is swept once every command it records is verified gone, and not before", async () => {
  await inCarriedWorld(async (world) => {
    const first = world.translator({ session: SESSION });
    const done = first.connect();
    const ended = await world.serve(done, { callId: "call-done", rowId: ROW, command: "echo ready" });
    const live = first.connect();
    const shell = await world.serve(live, { callId: "call-live", rowId: OTHER_ROW });
    expect(await ended.exited).toBe(0);
    first.witnesses.closeAll();
    const other = world.translator({ session: UNRELATED });
    await sweptAway(other, done);
    // Nothing of the folder is left, beside it or under it.
    const left = await namesUnder(world.folders);
    expect(left.filter((name) => name.startsWith(nameOf(world, done)))).toEqual([]);
    // The other folder records a command that still runs: it stays, for the translator that resumes its session.
    expect(await Bun.file(`${live.dir}/rows/${OTHER_ROW}.json`).exists()).toBe(true);
    expect(isProcessRunning(shell.pid)).toBe(true);
    const resumed = world.translator({ session: SESSION });
    await taken(resumed, RESUMES, OTHER_ROW);
    expect(rowsOf(resumed)).toEqual([OTHER_ROW]);
  });
});

test("a folder that records a launch for no row is swept only once that command too is verified gone", async () => {
  await inCarriedWorld(async (world) => {
    const first = world.translator({ session: SESSION });
    const witness = first.connect();
    const ended = await world.serve(witness, { callId: "call-done", rowId: ROW, command: "echo ready" });
    expect(await ended.exited).toBe(0);
    // A command Desktop was shown no row for, still running when its translator ends.
    const unseen = await world.serve(witness, { callId: "call-unseen", rowId: OTHER_ROW });
    witness.noteRowEnded?.(OTHER_ROW);
    first.witnesses.closeAll();
    const other = world.translator({ session: UNRELATED });
    await other.witnesses.takeOver(SWEEPS).swept;
    await other.witnesses.takeOver(SWEEPS).swept;
    expect(await Bun.file(`${witness.dir}/owner.json`).exists()).toBe(true);
    unseen.kill("SIGKILL");
    await unseen.exited;
    await sweptAway(other, witness);
  });
});

/** A folder nobody holds whose one command has ended: what a sweep removes, unless something keeps it. */
async function sweepable(world: CarriedWorld): Promise<LaunchWitness> {
  const first = world.translator({ session: SESSION });
  const witness = first.connect();
  const ended = await world.serve(witness, { callId: "call-done", rowId: ROW, command: "echo ready" });
  if ((await ended.exited) !== 0) {
    throw new Error("the command did not end in order");
  }
  first.witnesses.closeAll();
  return witness;
}

interface Obstruction {
  readonly label: string;
  spoil(dir: string): void;
  readonly mend: string;
}

const UNREADABLE: readonly Obstruction[] = [
  {
    label: "a row record that is a pipe nobody writes to",
    spoil: (dir: string): void => run(["mkfifo", "-m", "600", `${dir}/rows/${OTHER_ROW}.json`]),
    mend: `rows/${OTHER_ROW}.json`,
  },
  {
    label: "a row record that is a link to a record elsewhere",
    spoil: (dir: string): void =>
      run(["ln", "-s", `${dir}/rows/${ROW}.json`, `${dir}/rows/${OTHER_ROW}.json`]),
    mend: `rows/${OTHER_ROW}.json`,
  },
  {
    label: "a row record others may read",
    spoil: (dir: string): void => run(["chmod", "644", `${dir}/rows/${ROW}.json`]),
    mend: `rows/${ROW}.json`,
  },
  {
    label: "a row record larger than a record can be",
    spoil: (dir: string): void =>
      replacePrivateFileSync(`${dir}/rows/${OTHER_ROW}.json`, "x".repeat(TOO_LARGE)),
    mend: `rows/${OTHER_ROW}.json`,
  },
  {
    label: "a row record that is not whole",
    spoil: (dir: string): void => replacePrivateFileSync(`${dir}/rows/${OTHER_ROW}.json`, '{"format":2,'),
    mend: `rows/${OTHER_ROW}.json`,
  },
  {
    label: "a name among its rows that is no record's",
    spoil: (dir: string): void => replacePrivateFileSync(`${dir}/rows/stray`, ""),
    mend: "rows/stray",
  },
  {
    label: "a launch record that is a link",
    spoil: (dir: string): void =>
      run(["ln", "-s", `${dir}/owner.json`, `${dir}/launches/00000000-0000-4000-8000-00000000000f`]),
    mend: "launches/00000000-0000-4000-8000-00000000000f",
  },
  {
    label: "a launch that never said which process it is",
    spoil: (dir: string): void =>
      replacePrivateFileSync(`${dir}/launches/00000000-0000-4000-8000-00000000000f`, ""),
    mend: "launches/00000000-0000-4000-8000-00000000000f",
  },
];

test("any unsafe or unreadable record preserves its folder intact until that record is removed", async () => {
  await inCarriedWorld(async (world) => {
    const other = world.translator({ session: UNRELATED });
    for (const { label, spoil, mend } of UNREADABLE) {
      const witness = await sweepable(world);
      spoil(witness.dir);
      const before = await namesUnder(witness.dir);
      await other.witnesses.takeOver(SWEEPS).swept;
      await other.witnesses.takeOver(SWEEPS).swept;
      expect(await Bun.file(`${witness.dir}/owner.json`).exists(), label).toBe(true);
      expect(await Bun.file(`${witness.dir}/rows/${ROW}.json`).exists(), label).toBe(true);
      expect(await namesUnder(witness.dir), label).toEqual(before);
      // It was that record alone that kept the folder.
      run(["rm", "-f", "--", `${witness.dir}/${mend}`]);
      await sweptAway(other, witness, `folder swept after removing ${label}`);
      expect(await Bun.file(`${witness.dir}/rows/${ROW}.json`).exists(), label).toBe(false);
    }
  });
});

interface InvalidOwner {
  readonly label: string;
  /** Leaves the folder at `dir`, whose owner record says `owner`, with a record no translator can go by. */
  spoil(dir: string, owner: string): void;
}

const INVALID_OWNERS: readonly InvalidOwner[] = [
  { label: "no record at all", spoil: (dir: string): void => run(["rm", "--", `${dir}/owner.json`]) },
  {
    label: "a partial record",
    spoil: (dir: string, owner: string): void =>
      replacePrivateFileSync(`${dir}/owner.json`, owner.slice(0, owner.length / 2)),
  },
  {
    label: "an older format",
    spoil: (dir: string, owner: string): void =>
      replacePrivateFileSync(`${dir}/owner.json`, owner.replace('"format":2', '"format":1')),
  },
  {
    label: "a link to an owner record elsewhere",
    spoil: (dir: string): void => {
      run(["mv", `${dir}/owner.json`, `${dir}/owner.real`]);
      run(["ln", "-s", `${dir}/owner.real`, `${dir}/owner.json`]);
    },
  },
  {
    label: "a pipe nobody writes to",
    spoil: (dir: string): void => {
      run(["rm", "-f", "--", `${dir}/owner.json`]);
      run(["mkfifo", "-m", "600", `${dir}/owner.json`]);
    },
  },
  {
    label: "a record others may write",
    spoil: (dir: string): void => run(["chmod", "666", `${dir}/owner.json`]),
  },
];

test("a missing, partial, older or non-private owner record blocks both takeover and sweep, until its original bytes are back", async () => {
  await inCarriedWorld(async (world) => {
    const witness = await sweepable(world);
    const path = `${witness.dir}/owner.json`;
    const original = await Bun.file(path).text();
    const next = world.translator({ session: SESSION });
    const other = world.translator({ session: UNRELATED });
    for (const { label, spoil } of INVALID_OWNERS) {
      spoil(witness.dir, original);
      const before = await namesUnder(witness.dir);
      await next.witnesses.takeOver(RESUMES).swept;
      await other.witnesses.takeOver(SWEEPS).swept;
      expect(rowsOf(next), label).toEqual([]);
      // Its row is recorded where nothing says whose the folder is: never "no such task", and never anybody's.
      expect(await next.witnesses.carried.whereIs(ROW), label).toBe("unversioned");
      expect(await namesUnder(witness.dir), label).toEqual(before);
      run(["rm", "-f", "--", path, `${witness.dir}/owner.real`]);
      replacePrivateFileSync(path, original);
    }
    await sweptAway(other, witness);
    expect(await Bun.file(path).exists()).toBe(false);
  });
});

test("more folders that cannot be swept than one start looks at, nobody's and unverified, keep no other from being swept", async () => {
  await inCarriedWorld(async (world) => {
    const held = world.translator({ session: SESSION });
    for (let index = 0; index < MANY; index += 1) {
      // A row whose launch was never announced: its command is not verified gone, so its folder stays.
      held.connect().noteRow?.({
        rowId: `acp-task-00000000-0000-4000-8000-${String(index).padStart(ROW_DIGITS, "0")}`,
        toolUseId: `call-${index}`,
        launchName: `call-${index}`,
        launch: undefined,
        taskType: "local_bash",
        isBackgrounded: true,
        description: "",
      });
    }
    held.witnesses.closeAll();
    // As another build, or a translator that died while making them, left them: no owner record this build reads.
    for (let index = 0; index < MANY; index += 1) {
      run(["mkdir", "-m", "700", `${world.folders}/seatd-pipe-launches-${crypto.randomUUID()}`]);
    }
    const witness = await sweepable(world);
    const other = world.translator({ session: UNRELATED });
    await sweptAway(other, witness);
    // The one folder went, with nothing beside it; every other is where it was.
    const left = await namesUnder(world.folders);
    expect(left.filter((name) => name.startsWith(nameOf(world, witness)))).toEqual([]);
    expect(left.filter((name) => name.endsWith("/owner.json"))).toHaveLength(MANY);
    expect(left.filter((name) => !(name.includes("/") || name.endsWith(".lock")))).toHaveLength(MANY + MANY);
  });
});
