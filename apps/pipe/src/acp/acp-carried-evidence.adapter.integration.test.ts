import { afterAll, expect, test } from "bun:test";
import { replacePrivateFileSync } from "../adapters/host-files/replace-file.adapter.ts";
import { LAUNCHER, NO_ONE, OTHER_LAUNCHER } from "./_acp-carried-fixtures.ts";
import { inCarriedWorld, launchFileOf, run, servingIn } from "./_acp-carried-scene.ts";
import { isProcessRunning } from "./_acp-launch-witness-scene.ts";
import { endOwned, waitFor } from "./_acp-owned-processes.ts";
import type { AskedSession } from "./acp-carried-launches.policy.ts";
import { type FolderOwner, type FolderSession, ownerOf, ownerTextOf } from "./acp-carried-records.policy.ts";
import type { LaunchWitness } from "./acp-launch-witness.adapter.ts";

/*
 * What a translator does on evidence it cannot read, with the real witnesses, hook, shims, leases, shells and the
 * host's own process reads. A record that cannot be read is not a record that is not there: a row that two folders
 * lay claim to stays nobody's when one of the two can no longer be read, at every point a row is looked up, and a
 * folder whose owner record cannot be read is not removed for recording no row. Nor is one whose owner record reads
 * and is not the one its translator wrote, in any one field of it: nothing says how it came to differ. What each case
 * left running is asked of the system, and what it left recorded of the folders.
 */

afterAll(endOwned);

const ROW = "acp-task-00000000-0000-4000-8000-000000000001";
const OTHER_ROW = "acp-task-00000000-0000-4000-8000-000000000002";
const SESSION: FolderSession = { id: "session-a", launcher: LAUNCHER };
const UNRELATED: FolderSession = { id: "session-z", launcher: OTHER_LAUNCHER };
const ASKED: AskedSession = { ...NO_ONE, resumeId: SESSION.id, launcher: LAUNCHER };
const SWEEPS: AskedSession = { ...NO_ONE, resumeId: UNRELATED.id, launcher: OTHER_LAUNCHER };
/** Long enough for a signal that was sent to have ended the shell. */
const SETTLE_MS = 300;
/** Readable beyond its owner: such a record is another's as far as anything shows, and is not read. */
const OPEN_TO_OTHERS = "644";
const OWNER_ONLY = "600";
const NOBODYS = {
  kind: "unresolved",
  words: "State unknown: more than one launch claims it, so it could not be verified.",
} as const;

/** Everything a folder keeps as evidence, by its paths from the folder, sorted: its records, and any stop's mark. */
async function recordsIn(witness: LaunchWitness): Promise<readonly string[]> {
  const names = await Array.fromAsync(
    new Bun.Glob("{rows,launches,names,signalled}/**").scan({ cwd: witness.dir }),
  );
  return names.toSorted();
}

test("a row id that two folders held record stays nobody's while one of the two records cannot be read, and after: nothing is signalled, watched or removed, and it is listed once", async () => {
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
    const record = `${two.dir}/rows/${ROW}.json`;

    run("chmod", OPEN_TO_OTHERS, record);
    try {
      expect(await carried.stateOf(ROW)).toEqual(NOBODYS);
      expect(await carried.stop(ROW)).toEqual({ outcome: "ambiguous" });
      expect(carried.watch(ROW)).toBeUndefined();
      expect(carried.forget(ROW)).toBe(false);
    } finally {
      run("chmod", OWNER_ONLY, record);
    }
    expect(await carried.stateOf(ROW)).toEqual(NOBODYS);
    expect(await carried.stop(ROW)).toEqual({ outcome: "ambiguous" });
    expect(carried.rows().map((row) => row.rowId)).toEqual([ROW]);
    expect(carried.listed().map((row) => row.taskId)).toEqual([ROW]);

    await Bun.sleep(SETTLE_MS);
    expect([first, second].map((shell) => isProcessRunning(shell.pid))).toEqual([true, true]);
    expect([await recordsIn(one), await recordsIn(two)]).toEqual(kept);
  });
});

test("a row id that two folders record is nobody's to the translator that takes both over with one of the two records unreadable", async () => {
  await inCarriedWorld(async (world) => {
    const translator = world.translator({ session: SESSION });
    const one = translator.connect();
    const two = translator.connect();
    const first = await world.serve(one, { callId: "call-one", rowId: ROW });
    const second = await world.serve(two, { callId: "call-two", rowId: ROW });
    translator.witnesses.closeAll();
    const kept = [await recordsIn(one), await recordsIn(two)];
    const record = `${two.dir}/rows/${ROW}.json`;

    run("chmod", OPEN_TO_OTHERS, record);
    try {
      const next = world.translator({ session: SESSION });
      // Both folders, however long the host takes to give each lease back.
      await waitFor(
        async (): Promise<boolean> => {
          await next.witnesses.takeOver(ASKED).taken;
          return next.lines.filter((line) => line.includes("took over the commands")).length === 2;
        },
        "both folders taken over",
        (): boolean => false,
      );
      const { carried } = next.witnesses;
      expect(carried.rows().map((row) => row.rowId)).toEqual([ROW]);
      expect(await carried.stateOf(ROW)).toEqual(NOBODYS);
      expect(await carried.stop(ROW)).toEqual({ outcome: "ambiguous" });
      expect(carried.watch(ROW)).toBeUndefined();
      expect(carried.forget(ROW)).toBe(false);
    } finally {
      run("chmod", OWNER_ONLY, record);
    }
    await Bun.sleep(SETTLE_MS);
    expect([first, second].map((shell) => isProcessRunning(shell.pid))).toEqual([true, true]);
    expect([await recordsIn(one), await recordsIn(two)]).toEqual(kept);
  });
});

test("a Stop dispatches nothing when, once the host has answered, another folder held has an unreadable record under the row's id: the row is nobody's from then on", async () => {
  await inCarriedWorld(async (world) => {
    const translator = world.translator({ session: SESSION });
    const one = translator.connect();
    const two = translator.connect();
    const shell = await world.serve(one, { callId: "call-one", rowId: ROW });
    const other = await world.serve(two, { callId: "call-two", rowId: OTHER_ROW });
    one.close();
    two.close();
    const kept = await recordsIn(one);
    const { carried } = translator.witnesses;
    expect(await carried.stateOf(ROW)).toEqual({ kind: "restored" });

    // The Stop reads the row and its launch, and waits on what the host says of that command.
    const begun = carried.stop(ROW);
    // Before that wait is over the other folder has something under the row's id that is not read.
    const planted = `${two.dir}/rows/${ROW}.json`;
    replacePrivateFileSync(planted, "{}\n");
    run("chmod", OPEN_TO_OTHERS, planted);

    expect(await begun).toEqual({ outcome: "ambiguous" });
    // What was seen once is not unseen: the row stays nobody's when the other record is gone again.
    run("rm", planted);
    expect(await carried.stateOf(ROW)).toEqual(NOBODYS);
    expect(await carried.stop(ROW)).toEqual({ outcome: "ambiguous" });
    expect(carried.watch(ROW)).toBeUndefined();
    await Bun.sleep(SETTLE_MS);
    expect([shell, other].map((child) => isProcessRunning(child.pid))).toEqual([true, true]);
    expect(await recordsIn(one)).toEqual(kept);
  });
});

/** The owner record `text`, with one thing in it changed and all else as it was written. */
function ownerWith(text: string, change: (owner: FolderOwner) => FolderOwner): string {
  const owner = ownerOf(text);
  if (owner === undefined) {
    throw new Error("the folder's owner record did not read as one");
  }
  return ownerTextOf(change(owner));
}

/** The boot field of an owner record, as it is written. */
const BOOT_FIELD = /,"bootId":(?:"[^"]*"|null)/u;

/** An owner record that is not the one its translator wrote: how the written text is damaged, and what to call it. */
interface Damage {
  readonly label: string;
  damage(text: string): string;
}

const DAMAGES: readonly Damage[] = [
  { label: "reads as no owner record this build knows", damage: (): string => "{}\n" },
  { label: "is cut short", damage: (): string => '{"format":2,"generation":"' },
  // The record reads, as one of the very connection that made the folder: one field of it is not what was written.
  {
    label: "names its boot as empty, and all else as it was written",
    damage: (text: string): string =>
      ownerWith(text, (owner) => ({ ...owner, origin: { ...owner.origin, bootId: "" } })),
  },
  {
    label: "has no boot field, and all else as it was written",
    damage: (text: string): string => text.replace(BOOT_FIELD, ""),
  },
  {
    label: "names another pid space, and all else as it was written",
    damage: (text: string): string =>
      ownerWith(text, (owner) => ({ ...owner, origin: { ...owner.origin, pidDomain: "elsewhere" } })),
  },
  {
    label: "names another session, and all else as it was written",
    damage: (text: string): string =>
      ownerWith(text, (owner) => ({ ...owner, session: { ...owner.session, id: "session-b" } })),
  },
  {
    label: "names another launcher, and all else as it was written",
    damage: (text: string): string =>
      ownerWith(text, (owner) => ({ ...owner, session: { ...owner.session, launcher: OTHER_LAUNCHER } })),
  },
  {
    label: "names no launcher, and all else as it was written",
    damage: (text: string): string =>
      ownerWith(text, (owner) => ({ ...owner, session: { ...owner.session, launcher: undefined } })),
  },
];

test.each(DAMAGES)(
  "a folder that records no row when its connection closes, and whose owner record $label, is not removed: its records stay, at the close, when its translator lets it go and when another's start looks at it",
  async ({ damage }) => {
    await inCarriedWorld(async (world) => {
      const { first, witness, shell } = await servingIn(world, { session: SESSION, rowId: ROW });
      const owner = `${witness.dir}/owner.json`;
      const arrival = launchFileOf(witness, "call-a").path;
      // The row was told its end on its own connection, and its command runs on: the folder records no row.
      witness.noteRowEnded?.(ROW);
      const written = await Bun.file(owner).text();
      const damaged = damage(written);
      expect(damaged).not.toBe(written);
      replacePrivateFileSync(owner, damaged);
      const evidence = await recordsIn(witness);
      witness.close();

      expect(first.witnesses.carried.rows()).toEqual([]);
      expect(await recordsIn(witness)).toEqual(evidence);
      expect(await Bun.file(arrival).exists()).toBe(true);
      expect(await Bun.file(owner).text()).toBe(damaged);
      // What only a running connection needs is withdrawn.
      expect(await Bun.file(`${witness.dir}/.agents/hooks.json`).exists()).toBe(false);

      first.witnesses.closeAll();
      const other = world.translator({ session: UNRELATED });
      await other.witnesses.takeOver(SWEEPS).swept;
      await other.witnesses.takeOver(SWEEPS).swept;
      expect(await recordsIn(witness)).toEqual(evidence);
      expect(await Bun.file(owner).text()).toBe(damaged);
      expect(isProcessRunning(shell.pid)).toBe(true);
    });
  },
);

test("a folder that records no row when its connection closes, and whose owner record reads as the one written, is removed with its connection", async () => {
  await inCarriedWorld(async (world) => {
    const { first, witness } = await servingIn(world, { session: SESSION, rowId: ROW });
    witness.noteRowEnded?.(ROW);
    witness.close();
    expect(first.witnesses.carried.rows()).toEqual([]);
    expect(await Bun.file(`${witness.dir}/owner.json`).exists()).toBe(false);
  });
});
