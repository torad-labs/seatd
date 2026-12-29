import { afterAll, expect, test } from "bun:test";
import { replacePrivateFileSync } from "../adapters/host-files/replace-file.adapter.ts";
import { hostProcesses } from "../composition/platform.ts";
import { ASKED, OTHER_LAUNCHER, OTHER_ROW, ownerWith, ROW, SESSION } from "./_acp-carried-fixtures.ts";
import {
  inCarriedWorld,
  launchesSaidIn,
  ownerIn,
  recordsIn,
  servingIn,
  taken,
} from "./_acp-carried-scene.ts";
import { stopNamed, stopsUnder, watchNamed } from "./_acp-launch-stops-scene.ts";
import { isProcessRunning } from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import type { FolderSession } from "./acp-carried-records.policy.ts";

/*
 * Which rows a translator may act on, of the folders it holds, with the real witnesses, hook, shims, leases, shells
 * and the host's own process reads. A row is acted on only while it is the one row of its id, in a folder whose
 * records were read whole, held under the lease it was found under. Anything less is shown and left exactly as it
 * is: nothing is signalled and nothing is removed. What each case left running is asked of the system.
 */

afterAll(endOwned);

/** Long enough for a signal that was sent to have ended the shell. */
const SETTLE_MS = 300;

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

/** An owner record that is not the one its translator wrote: how the written text is damaged, and what to call it. */
interface Damage {
  readonly label: string;
  damage(text: string): string;
}

const DAMAGES: readonly Damage[] = [
  { label: "is not a record this build reads", damage: (): string => "{}\n" },
  { label: "is cut short", damage: (): string => '{"format":2,"generation":"' },
  {
    label: "names another session, and all else as it was written",
    damage: (text: string): string =>
      ownerWith(text, (owner) => ({ ...owner, session: { ...owner.session, id: "session-b" } })),
  },
];

test("an unreadable or changed owner at close preserves the row as unresolved and unsignalled", async () => {
  for (const { label, damage } of DAMAGES) {
    await inCarriedWorld(async (world) => {
      const { first, witness, shell } = await servingIn(world, { session: SESSION, rowId: ROW });
      const before = await recordsIn(witness);
      const damaged = damage(await Bun.file(`${witness.dir}/owner.json`).text());
      replacePrivateFileSync(`${witness.dir}/owner.json`, damaged);
      witness.close();
      const { carried } = first.witnesses;

      expect(await recordsIn(witness), label).toEqual(before);
      expect(before, label).toContain(`rows/${ROW}.json`);
      expect(
        carried.rows().map((row) => row.rowId),
        label,
      ).toEqual([ROW]);
      expect(
        carried.listed().map((row) => row.taskId),
        label,
      ).toEqual([ROW]);
      expect(await carried.stateOf(ROW), label).toMatchObject({ kind: "unresolved" });
      expect(await carried.stop(ROW), label).toEqual({ outcome: "unverified" });
      expect(carried.watch(ROW), label).toBeUndefined();
      carried.forget(ROW);

      await Bun.sleep(SETTLE_MS);
      expect(isProcessRunning(shell.pid), label).toBe(true);
      expect(await recordsIn(witness), label).toEqual(before);
      expect(await Bun.file(`${witness.dir}/owner.json`).text(), label).toBe(damaged);
      expect(
        first.lines.filter((line) => line.includes("kept as unresolved")),
        label,
      ).toHaveLength(1);
    });
  }
});

test("a folder whose rows cannot all be read is taken over without its owner record being rewritten, and is shown as unresolved: its ownership moves on only once it was read whole", async () => {
  await inCarriedWorld(async (world) => {
    const { first, witness, shell } = await servingIn(world, { session: SESSION, rowId: ROW });
    witness.close();
    // A row's record that reads as no row: what the folder records is then not known whole.
    const torn = `${witness.dir}/rows/acp-task-00000000-0000-4000-8000-000000000009.json`;
    replacePrivateFileSync(torn, "torn");
    first.witnesses.closeAll();
    const before = await recordsIn(witness);

    const resumed: FolderSession = { id: SESSION.id, launcher: OTHER_LAUNCHER };
    const next = world.translator({ session: resumed });
    const { swept } = await taken(next, { ...ASKED, launcher: OTHER_LAUNCHER }, ROW);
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

    await swept;
    next.witnesses.closeAll();
    await Bun.file(torn).delete();
    const recovered = world.translator({ session: resumed });
    await taken(recovered, { ...ASKED, launcher: OTHER_LAUNCHER }, ROW);
    expect((await ownerIn(witness))?.session).toEqual(resumed);
    expect(await recovered.witnesses.carried.stateOf(ROW)).toEqual({ kind: "restored" });
    expect(isProcessRunning(shell.pid)).toBe(true);
  });
});
