import { afterAll, expect, test } from "bun:test";
import { readRowSync } from "../adapters/host-files/launch-carry-files.adapter.ts";
import { LAUNCHER, NO_ONE, OTHER_LAUNCHER } from "./_acp-carried-fixtures.ts";
import { putRow, rowAs } from "./_acp-carried-gate.ts";
import {
  type CarriedWorld,
  inCarriedWorld,
  run,
  servingIn,
  type Translator,
  taken,
} from "./_acp-carried-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import type { AskedSession } from "./acp-carried-launches.policy.ts";
import { type CarriedRowRecord, type FolderSession, rowOf } from "./acp-carried-records.policy.ts";
import type { LaunchWitness } from "./acp-launch-witness.adapter.ts";

/*
 * What a translator does to a row's record on the row's own open connection when the record is not the one it
 * wrote, with the real witnesses, hook, shims, shells and the host's own lease. That a row ended or changed says what
 * Desktop is shown, and nothing of whose bytes lie under the row's id: a record that cannot be read, or reads as
 * another, is neither removed nor written over, and its folder is kept when the connection closes.
 *
 * The record a translator wrote itself is written over and removed as ever, on its first connection and on one it
 * opens after it took over what an earlier translator of its session left, at a resume or at a clear: the rows it
 * took over lie in the folder it took over, and are not the rows of its own connection.
 */

afterAll(endOwned);

const ROW = "acp-task-00000000-0000-4000-8000-000000000001";
/** A row of a connection opened after a take-over. */
const OWN_ROW = "acp-task-00000000-0000-4000-8000-000000000002";
const SESSION: FolderSession = { id: "session-a", launcher: LAUNCHER };
const LEFT = "is left as it is";

/** An open connection with one command running and its row recorded, and the row as its record then said. */
interface Recorded {
  readonly first: Translator;
  readonly witness: LaunchWitness;
  readonly row: CarriedRowRecord;
}

/** The row the folder records under `rowId`, as its record says it. */
function rowRecordedIn(dir: string, rowId: string): CarriedRowRecord {
  const read = readRowSync(dir, rowId);
  let text = "";
  if (read.kind === "record") {
    ({ text } = read);
  }
  const row = rowOf(text);
  if (row === undefined) {
    throw new Error("the row was not recorded");
  }
  return row;
}

async function recordedIn(world: CarriedWorld): Promise<Recorded> {
  const { first, witness } = await servingIn(world, { session: SESSION, rowId: ROW });
  return { first, witness, row: rowRecordedIn(witness.dir, ROW) };
}

/** How a row's record comes to be another than the one its translator wrote. */
const DAMAGES: readonly { readonly label: string; damage(dir: string): void }[] = [
  {
    label: "opened to others",
    damage: (dir: string): void => run("chmod", "644", `${dir}/rows/${ROW}.json`),
  },
  {
    label: "written again to say another thing",
    damage: (dir: string): void => putRow(dir, ROW, { isBackgrounded: false }),
  },
];

test.each(DAMAGES)(
  "a row's record $label is not removed when the row ends on its own connection, and its folder is kept when the connection closes",
  async ({ damage }) => {
    await inCarriedWorld(async (world) => {
      const { first, witness } = await recordedIn(world);
      damage(witness.dir);
      const damaged = rowAs(witness.dir, ROW);
      witness.noteRowEnded?.(ROW);
      expect(rowAs(witness.dir, ROW)).toBe(damaged);
      expect(first.lines.filter((line) => line.includes(LEFT))).toHaveLength(1);
      witness.close();
      expect(rowAs(witness.dir, ROW)).toBe(damaged);
      expect(await Bun.file(`${witness.dir}/owner.json`).exists()).toBe(true);
    });
  },
);

test.each(DAMAGES)(
  "a row's record $label is not written over when the row changes on its own connection",
  async ({ damage }) => {
    await inCarriedWorld(async (world) => {
      const { first, witness, row } = await recordedIn(world);
      damage(witness.dir);
      const damaged = rowAs(witness.dir, ROW);
      witness.noteRow?.({ ...row, launch: "conflict", description: "changed" });
      expect(rowAs(witness.dir, ROW)).toBe(damaged);
      expect(first.lines.filter((line) => line.includes(LEFT))).toHaveLength(1);
    });
  },
);

test("a row's record that is the one its translator wrote is written over when the row changes, and removed when the row ends", async () => {
  await inCarriedWorld(async (world) => {
    const { first, witness, row } = await recordedIn(world);
    const written = rowAs(witness.dir, ROW);
    witness.noteRow?.({ ...row, launch: "conflict", description: "changed" });
    const changed = rowAs(witness.dir, ROW);
    expect(changed).toStartWith("record: ");
    expect(changed).not.toBe(written);
    witness.noteRowEnded?.(ROW);
    expect(rowAs(witness.dir, ROW)).toBe("absent");
    expect(first.lines.filter((line) => line.includes(LEFT))).toEqual([]);
  });
});

/** How a later translator stands to the session whose translator left the row: what it runs, and what it was started with. */
const LATER: readonly {
  readonly label: string;
  readonly session: FolderSession;
  readonly asked: AskedSession;
}[] = [
  {
    label: "resumes the session",
    session: { id: SESSION.id, launcher: OTHER_LAUNCHER },
    asked: { ...NO_ONE, resumeId: SESSION.id, launcher: OTHER_LAUNCHER },
  },
  {
    label: "begins a session in its place at a clear",
    session: { id: "session-b", launcher: LAUNCHER },
    asked: { ...NO_ONE, succeeds: SESSION.id, launcher: LAUNCHER },
  },
];

test.each(LATER)(
  "a translator that $label and takes over the row left to it writes, writes over and removes the record of a row of its own connection as ever, and its Stop of the row it took over ends that row's command",
  async ({ session, asked }) => {
    await inCarriedWorld(async (world) => {
      const { first, shell } = await servingIn(world, { session: SESSION, rowId: ROW });
      first.witnesses.closeAll();
      const next = world.translator({ session });
      await taken(next, asked, ROW);

      const own = next.connect();
      await world.serve(own, { callId: "call-b", rowId: OWN_ROW });
      const written = rowAs(own.dir, OWN_ROW);
      expect(written).toStartWith("record: ");
      own.noteRow?.({ ...rowRecordedIn(own.dir, OWN_ROW), launch: "conflict", description: "changed" });
      const changed = rowAs(own.dir, OWN_ROW);
      expect(changed).toStartWith("record: ");
      expect(changed).not.toBe(written);
      own.noteRowEnded?.(OWN_ROW);
      expect(rowAs(own.dir, OWN_ROW)).toBe("absent");
      expect(next.lines.filter((line) => line.includes(LEFT))).toEqual([]);

      expect(await next.witnesses.carried.stop(ROW)).toEqual({ outcome: "stopped" });
      await shell.exited;
      expect(shell.signalCode).toBe("SIGTERM");
    });
  },
);
