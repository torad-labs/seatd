import { afterAll, expect, test } from "bun:test";
import { replacePrivateFileSync } from "../adapters/host-files/replace-file.adapter.ts";
import { hostProcesses } from "../composition/platform.ts";
import { LAUNCHER, NO_ONE, OTHER_LAUNCHER } from "./_acp-carried-fixtures.ts";
import { inCarriedWorld, ownerIn, servingIn, taken } from "./_acp-carried-scene.ts";
import { stopNamed, stopsUnder, watchNamed } from "./_acp-launch-stops-scene.ts";
import { CONVERSATION, isProcessRunning, STEP } from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import type { AskedSession } from "./acp-carried-launches.policy.ts";
import { type FolderSession, ownerOf, ownerTextOf } from "./acp-carried-records.policy.ts";
import { parseJsonRecordLine, stringField } from "./acp-json.policy.ts";
import type { LaunchWitness } from "./acp-launch-witness.adapter.ts";

/*
 * Which rows a translator may act on, of the folders it holds, with the real witnesses, hook, shims, leases, shells
 * and the host's own process reads. A row is acted on only while it is the one row of its id, in a folder whose
 * records were read whole, held under the lease it was found under. Anything less is shown and left exactly as it
 * is: nothing is signalled and nothing is removed. What each case left running is asked of the system.
 */

afterAll(endOwned);

const ROW = "acp-task-00000000-0000-4000-8000-000000000001";
const SESSION: FolderSession = { id: "session-a", launcher: LAUNCHER };
/** A translator that resumes the session, started by a launcher it read alive. */
const ASKED: AskedSession = { ...NO_ONE, resumeId: SESSION.id, launcher: LAUNCHER };
/** Long enough for a signal that was sent to have ended the shell. */
const SETTLE_MS = 300;

const OTHER_ROW = "acp-task-00000000-0000-4000-8000-000000000002";
/** The task `agy` makes of the call the carried world's hook announces, at that hook's step. */
const TASK_OF_CALL = `${CONVERSATION}/task-${STEP}`;

/** What each row's record in the folder says of its launch, in the order of their ids. */
async function launchesSaidIn(witness: LaunchWitness): Promise<readonly (string | undefined)[]> {
  const names = await Array.fromAsync(new Bun.Glob("*.json").scan({ cwd: `${witness.dir}/rows` }));
  const texts = await Promise.all(
    names.toSorted().map((name) => Bun.file(`${witness.dir}/rows/${name}`).text()),
  );
  return texts.map((text) => stringField(parseJsonRecordLine(text.trim()), "launch"));
}

/** The records a folder keeps, by their paths from it, sorted. */
async function recordsIn(witness: LaunchWitness): Promise<readonly string[]> {
  const names = await Array.fromAsync(new Bun.Glob("{rows,launches,names}/**").scan({ cwd: witness.dir }));
  return names.toSorted();
}

test("a row id that two folders held record is nobody's: it is listed once, its Stop is refused as ambiguous, nothing is signalled, watched or removed", async () => {
  await inCarriedWorld(async (world) => {
    const translator = world.translator({ session: SESSION });
    const one = translator.connect();
    const two = translator.connect();
    const first = await world.serve(one, { callId: "call-one", rowId: ROW });
    const second = await world.serve(two, { callId: "call-two", rowId: ROW });
    one.close();
    two.close();
    const kept = [await recordsIn(one), await recordsIn(two)];
    const { carried } = translator.witnesses;

    expect(carried.rows().map((row) => row.rowId)).toEqual([ROW]);
    expect(await carried.stateOf(ROW)).toMatchObject({ kind: "unresolved" });
    expect(await carried.stop(ROW)).toEqual({ outcome: "ambiguous" });
    expect(carried.watch(ROW)).toBeUndefined();
    expect(carried.forget(ROW)).toBe(false);
    expect(carried.listed().map((row) => row.taskId)).toEqual([ROW]);

    await Bun.sleep(SETTLE_MS);
    expect([first, second].map((shell) => isProcessRunning(shell.pid))).toEqual([true, true]);
    expect([await recordsIn(one), await recordsIn(two)]).toEqual(kept);
  });
});

test("a launch that rows of two names claim is nobody's for good: the launch is recorded as nobody's with no row's record rewritten, and each row is still refused, here and by the translator that takes the folder over", async () => {
  await inCarriedWorld(async (world) => {
    const first = world.translator({ session: SESSION });
    const witness = first.connect();
    // The hook records the launch under the call's id and under the task `agy` makes of it. A row is recorded
    // under each name, neither bound to a launch: each would be told by its name, and both names say this launch.
    const shell = await world.serve(witness, { callId: "call-a", rowId: ROW, isBound: false });
    witness.noteRow?.({
      rowId: OTHER_ROW,
      toolUseId: TASK_OF_CALL,
      launchName: TASK_OF_CALL,
      launch: undefined,
      taskType: "local_bash",
      isBackgrounded: true,
      description: "another row",
    });
    witness.close();
    const { carried } = first.witnesses;
    const said = await launchesSaidIn(witness);

    expect(await carried.stop(ROW)).toEqual({ outcome: "ambiguous" });
    // One record says it, of the launch: each row's record goes on saying what it claimed.
    expect(await Array.fromAsync(new Bun.Glob("disputed/*").scan({ cwd: witness.dir }))).toHaveLength(1);
    expect(await launchesSaidIn(witness)).toEqual(said);
    // Neither row is forgotten for the asking: nothing says either ended, and each is evidence of the other's claim.
    expect(carried.forget(OTHER_ROW)).toBe(false);
    expect(carried.rows().map((row) => row.rowId)).toEqual([ROW, OTHER_ROW]);
    expect(await carried.stateOf(ROW)).toMatchObject({ kind: "unresolved" });
    expect(await carried.stop(ROW)).toEqual({ outcome: "ambiguous" });
    expect(carried.watch(ROW)).toBeUndefined();

    first.witnesses.closeAll();
    const next = world.translator({ session: SESSION });
    await taken(next, ASKED, ROW);
    expect(await next.witnesses.carried.stop(ROW)).toEqual({ outcome: "ambiguous" });
    await Bun.sleep(SETTLE_MS);
    expect(isProcessRunning(shell.pid)).toBe(true);
  });
});

test("a Stop begun before its translator let the folder go dispatches nothing after: the command runs on, and the translator that took the folder stops it", async () => {
  await inCarriedWorld(async (world) => {
    const { first, witness, shell } = await servingIn(world, { session: SESSION, rowId: ROW });
    witness.close();
    // The Stop reads the row and its launch, and waits on what the host says of the command.
    const begun = first.witnesses.carried.stop(ROW);
    // Before that wait is over the translator lets every folder go, and another of its session takes this one.
    first.witnesses.closeAll();
    const next = world.translator({ session: SESSION });
    await taken(next, ASKED, ROW);

    expect(await begun).toBeUndefined();
    await Bun.sleep(SETTLE_MS);
    expect(isProcessRunning(shell.pid)).toBe(true);
    expect(await next.witnesses.carried.stateOf(ROW)).toEqual({ kind: "restored" });

    expect(await next.witnesses.carried.stop(ROW)).toEqual({ outcome: "stopped" });
    await shell.exited;
    expect(shell.signalCode).toBe("SIGTERM");
  });
});

test("a row that names another launch once the host has answered is of no launch that can be told: its Stop dispatches nothing, and neither command is signalled", async () => {
  await inCarriedWorld(async (world) => {
    const { first, witness, shell } = await servingIn(world, { session: SESSION, rowId: ROW });
    const other = await world.serve(witness, { callId: "call-b", rowId: OTHER_ROW });
    witness.close();
    const path = `${witness.dir}/rows/${ROW}.json`;
    const [was, others] = await launchesSaidIn(witness);
    const renamed = (await Bun.file(path).text()).replace(was ?? "", others ?? "");
    // The Stop reads the row and its launch, and waits on what the host says of that command.
    const begun = first.witnesses.carried.stop(ROW);
    // Before that wait is over the row's record names the folder's other launch.
    replacePrivateFileSync(path, renamed);

    expect(await begun).toEqual({ outcome: "unidentified" });
    expect(await launchesSaidIn(witness)).toEqual([others, others]);
    await Bun.sleep(SETTLE_MS);
    expect([shell, other].map((child) => isProcessRunning(child.pid))).toEqual([true, true]);
  });
});

test("a connection's stops that were closed start no Stop and no watch: the command is sent nothing", async () => {
  await inCarriedWorld(async (world) => {
    const { witness, shell } = await servingIn(world, { session: SESSION, rowId: ROW });
    const lines: string[] = [];
    const launches = stopsUnder({
      witnessDir: witness.dir,
      facts: hostProcesses,
      log: (line: string): void => {
        lines.push(line);
      },
    });
    launches.close();

    expect(await stopNamed(launches, "call-a")).toEqual({ outcome: "unverified" });
    expect(watchNamed(launches, "call-a")).toBeUndefined();
    await Bun.sleep(SETTLE_MS);
    expect(isProcessRunning(shell.pid)).toBe(true);
    expect(lines).toEqual(["seatd-pipe: stop_task call-a: nothing was signalled; its connection is closed"]);
  });
});

/** The owner record `text` of another session: the one thing in it that is not what its holder wrote. */
function ofAnotherSession(text: string): string {
  const owner = ownerOf(text);
  if (owner === undefined) {
    throw new Error("the folder's owner record did not read as one");
  }
  return ownerTextOf({ ...owner, session: { ...owner.session, id: "session-b" } });
}

/** An owner record that is not the one its translator wrote: how the written text is damaged, and what to call it. */
interface Damage {
  readonly label: string;
  damage(text: string): string;
}

const DAMAGES: readonly Damage[] = [
  { label: "is not a record this build reads", damage: (): string => "{}\n" },
  { label: "is cut short", damage: (): string => '{"format":2,"generation":"' },
  { label: "names another session, and all else as it was written", damage: ofAnotherSession },
];

test.each(DAMAGES)(
  "a folder whose owner record $label when its connection closes is kept whole and shown as unresolved: nothing of it is removed, signalled or watched",
  async ({ damage }) => {
    await inCarriedWorld(async (world) => {
      const { first, witness, shell } = await servingIn(world, { session: SESSION, rowId: ROW });
      const before = await recordsIn(witness);
      const damaged = damage(await Bun.file(`${witness.dir}/owner.json`).text());
      replacePrivateFileSync(`${witness.dir}/owner.json`, damaged);
      witness.close();
      const { carried } = first.witnesses;

      expect(await recordsIn(witness)).toEqual(before);
      expect(before).toContain(`rows/${ROW}.json`);
      expect(carried.rows().map((row) => row.rowId)).toEqual([ROW]);
      expect(carried.listed().map((row) => row.taskId)).toEqual([ROW]);
      expect(await carried.stateOf(ROW)).toMatchObject({ kind: "unresolved" });
      expect(await carried.stop(ROW)).toEqual({ outcome: "unverified" });
      expect(carried.watch(ROW)).toBeUndefined();
      carried.forget(ROW);

      await Bun.sleep(SETTLE_MS);
      expect(isProcessRunning(shell.pid)).toBe(true);
      expect(await recordsIn(witness)).toEqual(before);
      expect(await Bun.file(`${witness.dir}/owner.json`).text()).toBe(damaged);
      expect(first.lines.filter((line) => line.includes("kept as unresolved"))).toHaveLength(1);
    });
  },
);

test("a folder whose rows cannot all be read is taken over without its owner record being rewritten, and is shown as unresolved: its ownership moves on only once it was read whole", async () => {
  await inCarriedWorld(async (world) => {
    const { first, witness, shell } = await servingIn(world, { session: SESSION, rowId: ROW });
    witness.close();
    // A row's record that reads as no row: what the folder records is then not known whole.
    replacePrivateFileSync(`${witness.dir}/rows/acp-task-00000000-0000-4000-8000-000000000009.json`, "torn");
    first.witnesses.closeAll();
    const before = await recordsIn(witness);

    const resumed: FolderSession = { id: SESSION.id, launcher: OTHER_LAUNCHER };
    const next = world.translator({ session: resumed });
    await taken(next, { ...ASKED, launcher: OTHER_LAUNCHER }, ROW);
    const { carried } = next.witnesses;

    // The owner record still names the launcher that ran the session before: it was not advanced.
    expect((await ownerIn(witness))?.session).toEqual(SESSION);
    expect(await carried.stateOf(ROW)).toMatchObject({ kind: "unresolved" });
    expect(await carried.stop(ROW)).toEqual({ outcome: "unverified" });
    carried.forget(ROW);
    await Bun.sleep(SETTLE_MS);
    expect(isProcessRunning(shell.pid)).toBe(true);
    expect(await recordsIn(witness)).toEqual(before);
    expect(next.lines.filter((line) => line.includes("kept as unresolved"))).toHaveLength(1);
  });
});

test("a folder read whole is taken over with its owner record naming the session's new launcher", async () => {
  await inCarriedWorld(async (world) => {
    const { first, witness } = await servingIn(world, { session: SESSION, rowId: ROW });
    witness.close();
    first.witnesses.closeAll();
    const resumed: FolderSession = { id: SESSION.id, launcher: OTHER_LAUNCHER };
    const next = world.translator({ session: resumed });
    await taken(next, { ...ASKED, launcher: OTHER_LAUNCHER }, ROW);
    expect((await ownerIn(witness))?.session).toEqual(resumed);
    expect(await next.witnesses.carried.stateOf(ROW)).toEqual({ kind: "restored" });
  });
});
