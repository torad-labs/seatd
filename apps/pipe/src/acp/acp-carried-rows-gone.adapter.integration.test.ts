import { afterAll, expect, test } from "bun:test";
import { LAUNCHER, NO_ONE, OTHER_LAUNCHER } from "./_acp-carried-fixtures.ts";
import { atNextTurn, dropRow, rowsReadLater, tellingLease } from "./_acp-carried-gate.ts";
import {
  type CarriedWorld,
  inCarriedWorld,
  ownerIn,
  rowsOf,
  servingIn,
  type Translator,
} from "./_acp-carried-scene.ts";
import { isProcessRunning, type Launched } from "./_acp-launch-witness-scene.ts";
import { endOwned, waitFor } from "./_acp-owned-processes.ts";
import type { AskedSession } from "./acp-carried-launches.policy.ts";
import type { FolderSession } from "./acp-carried-records.policy.ts";
import type { LaunchWitness } from "./acp-launch-witness.adapter.ts";

/*
 * What a take-over does with a folder that holds fewer rows when it reads them than when it listed them, with the
 * real witnesses, hook, shims, shells, the host's own lease and process reads. A take-over lists a folder's rows once
 * and reads them over more than one turn of the event loop. A row that was listed and is not there to read is not a
 * row the folder never recorded: what the folder records is then not known whole, so its owner record is not advanced
 * and nothing is done through its rows.
 */

afterAll(endOwned);

const ROW = "acp-task-00000000-0000-4000-8000-000000000001";
const SESSION: FolderSession = { id: "session-a", launcher: LAUNCHER };
/** The session as a translator that resumes it under another launcher runs it: what an owner record advanced names. */
const RESUMED: FolderSession = { id: SESSION.id, launcher: OTHER_LAUNCHER };
const ASKED: AskedSession = { ...NO_ONE, resumeId: SESSION.id, launcher: OTHER_LAUNCHER };
/** Long enough for a signal that was sent to have ended the shell. */
const SETTLE_MS = 300;
/** More rows than any reader reads in the turn it lists them in (`acp-carried-turns.adapter.ts`). */
const MORE_ROWS = 65;

/** Shows `MORE_ROWS` further rows on the witness's connection, each waiting by a name of its own for its launch. */
function showMore(witness: LaunchWitness): void {
  for (const index of Array.from({ length: MORE_ROWS }).keys()) {
    const name = `call-more-${index}`;
    witness.noteRow?.({
      rowId: `acp-task-more-${index}`,
      toolUseId: name,
      launchName: name,
      launch: undefined,
      taskType: "local_bash",
      isBackgrounded: true,
      description: "a command shown before any launch of it was known",
    });
  }
}

/** A folder an earlier translator left with many rows, one of a command still running, and the one that asked for it. */
interface Asked {
  readonly witness: LaunchWitness;
  readonly shell: Launched;
  readonly next: Translator;
  /** A row the take-over read at a later turn than the one it listed the rows in; nothing when there was none. */
  readonly later: string | undefined;
}

/**
 * An earlier translator of the session leaves a folder with the row's command running and more rows than are read in
 * one turn, and the next one, resuming the session, takes over what it left. With `isDropped`, the record of one row
 * that the take-over reads at a later turn is removed at the turn of the event loop after the take-over was given the
 * folder's lease: so after it listed the folder's rows, and before it read that one.
 */
async function askedFor(world: CarriedWorld, isDropped: boolean): Promise<Asked> {
  const { first, witness, shell } = await servingIn(world, { session: SESSION, rowId: ROW });
  showMore(witness);
  first.witnesses.closeAll();
  const { dir } = witness;
  let isGiven = false;
  let later: string | undefined;
  const lease = tellingLease(dir, (): void => {
    if (isGiven) {
      return;
    }
    isGiven = true;
    // Listed in the turn the take-over lists them in, with nothing changed between the two.
    later = rowsReadLater(dir).find((rowId) => rowId !== ROW);
    if (isDropped && later !== undefined) {
      const gone = later;
      atNextTurn((): void => dropRow(dir, gone));
    }
  });
  const next = world.translator({ session: RESUMED, lease });
  // However long the host takes to give the folder's lease back.
  await waitFor(
    async (): Promise<boolean> => {
      await next.witnesses.takeOver(ASKED).taken;
      return isGiven;
    },
    "the folder's lease given to the take-over",
    (): boolean => false,
  );
  return { witness, shell, next, later };
}

test("a folder that holds a row fewer when a take-over reads its rows than when it listed them is held as unresolved, the row that is gone among its rows: its owner record is not advanced, and nothing is done through its rows", async () => {
  await inCarriedWorld(async (world) => {
    const { witness, shell, next, later } = await askedFor(world, true);
    const { carried } = next.witnesses;
    expect(later).toBeDefined();
    const gone = later ?? "";
    // The owner record still names the launcher that ran the session before: it was not advanced.
    expect((await ownerIn(witness))?.session).toEqual(SESSION);
    expect(await carried.stateOf(ROW)).toMatchObject({ kind: "unresolved" });
    expect(await carried.stop(ROW)).toEqual({ outcome: "unverified" });
    // The row that was listed and is gone is held too, by its id, as one whose state is not known.
    expect(rowsOf(next)).toContain(gone);
    expect(carried.listed().map((row) => row.taskId)).toContain(gone);
    expect(await carried.stateOf(gone)).toMatchObject({ kind: "unresolved" });
    expect(await carried.stop(gone)).toEqual({ outcome: "unverified" });
    await Bun.sleep(SETTLE_MS);
    expect(isProcessRunning(shell.pid)).toBe(true);
    expect(next.lines.filter((line) => line.includes("kept as unresolved"))).toHaveLength(1);
  });
});

test("a folder whose rows are all there when a take-over reads them is taken over whole, the rows read at a later turn among them: its owner record names the session's new launcher, and its Stop ends its command", async () => {
  await inCarriedWorld(async (world) => {
    const { witness, shell, next, later } = await askedFor(world, false);
    expect(later).toBeDefined();
    expect(rowsOf(next)).toContain(later ?? "");
    expect(rowsOf(next)).toContain(ROW);
    expect((await ownerIn(witness))?.session).toEqual(RESUMED);
    expect(next.lines.filter((line) => line.includes("kept as unresolved"))).toEqual([]);
    expect(await next.witnesses.carried.stop(ROW)).toEqual({ outcome: "stopped" });
    await shell.exited;
    expect(shell.signalCode).toBe("SIGTERM");
  });
});
