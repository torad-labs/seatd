import { afterAll, expect, test } from "bun:test";
import { LAUNCHER, NO_ONE } from "./_acp-carried-fixtures.ts";
import {
  type CarriedWorld,
  inCarriedWorld,
  namesUnder,
  SERVE,
  type Translator,
} from "./_acp-carried-scene.ts";
import { isProcessRunning, type Launched } from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import type { AskedSession } from "./acp-carried-launches.policy.ts";
import type { FolderSession } from "./acp-carried-records.policy.ts";
import type { LaunchWitness } from "./acp-launch-witness.adapter.ts";

/*
 * A row its connection's folder does not record is not recoverable, and is never shown as if it were: once its
 * connection closes it is listed as of a state not known, its Stop is refused, and nothing is looked up, signalled,
 * watched or removed through it. With the real witnesses, hook, shims, leases, folders and shells: the write that
 * fails is refused by the file system itself, and what each case left running is asked of the system.
 */

afterAll(endOwned);

const ROW = "acp-task-00000000-0000-4000-8000-000000000001";
const SESSION: FolderSession = { id: "session-a", launcher: LAUNCHER };
const ASKED: AskedSession = { ...NO_ONE, resumeId: SESSION.id, launcher: LAUNCHER };
/** Long enough for a signal that was sent to have ended the shell. */
const SETTLE_MS = 300;
const UNKNOWN = {
  kind: "unresolved",
  words: "State unknown: it could not be verified whether this command still runs.",
};
const NOT_RECORDED = "seatd-pipe: a row is not recorded";
const SHOWN_UNRESOLVED =
  "seatd-pipe: 1 row(s) of a closed connection were not recorded; they are shown as unresolved";

/** Whether the witness's folder is still there. */
async function isThere(witness: LaunchWitness): Promise<boolean> {
  const found = await Bun.$`test -d ${witness.dir}`.nothrow().quiet();
  return found.exitCode === 0;
}

/** What the translator says and does of the row, asked every way it can be; and whether the command still runs after. */
async function seenOf(translator: Translator, shell: Launched): Promise<Record<string, unknown>> {
  const { carried } = translator.witnesses;
  const asked = {
    rows: carried.rows().map((row) => row.rowId),
    row: carried.rowOf(ROW)?.rowId,
    listed: carried.listed(),
    state: await carried.stateOf(ROW),
    stop: await carried.stop(ROW),
    isWatched: carried.watch(ROW) !== undefined,
  };
  await Bun.sleep(SETTLE_MS);
  return {
    ...asked,
    isRunning: isProcessRunning(shell.pid),
    saidNotRecorded: translator.lines.filter((line) => line.startsWith(NOT_RECORDED)).length,
    isSaidUnresolved: translator.lines.includes(SHOWN_UNRESOLVED),
  };
}

/** The row shown as of a state not known, with nothing done through it, and its command running on. */
const LEFT_UNRESOLVED: Record<string, unknown> = {
  rows: [ROW],
  row: ROW,
  listed: [{ taskId: ROW, taskType: "local_bash", description: SERVE }],
  state: UNKNOWN,
  stop: { outcome: "unverified" },
  isWatched: false,
  isRunning: true,
  saidNotRecorded: 1,
  isSaidUnresolved: true,
};

/** A translator of the session with one connection open, whose folder it holds. */
function connected(world: CarriedWorld): { readonly first: Translator; readonly witness: LaunchWitness } {
  const first = world.translator({ session: SESSION });
  return { first, witness: first.connect() };
}

test("a row whose record the file system refused is shown as unresolved once its connection closes: its Stop is refused, nothing is signalled or watched, and its folder is kept with what it recorded", async () => {
  await inCarriedWorld(async (world) => {
    const { first, witness } = connected(world);
    // Where the folder keeps its rows is now a file: no row's record can be put there.
    await Bun.$`rm -rf ${witness.dir}/rows`.quiet();
    await Bun.write(`${witness.dir}/rows`, "");
    const shell = await world.serve(witness, { callId: "call-a", rowId: ROW });
    witness.close();

    expect(await seenOf(first, shell)).toEqual(LEFT_UNRESOLVED);
    const kept = await namesUnder(witness.dir);
    expect(kept).toContain("owner.json");
    expect(kept.filter((name) => name.startsWith("launches/"))).toHaveLength(1);
    expect(kept.filter((name) => name.startsWith("signalled"))).toEqual([]);
  });
});

test("a row that is known by no name a record takes leaves no earlier record of itself, and is shown as unresolved once its connection closes; its folder is kept, and a later translator is told nothing of the row", async () => {
  await inCarriedWorld(async (world) => {
    const { first, witness } = connected(world);
    const shell = await world.serve(witness, { callId: "call-a", rowId: ROW });
    expect(await namesUnder(witness.dir)).toContain(`rows/${ROW}.json`);
    // The row is now known by a name no record takes: what the folder said of it before is of another state.
    witness.noteRow?.({
      rowId: ROW,
      toolUseId: "call-a",
      launchName: "a name with spaces",
      launch: undefined,
      taskType: "local_bash",
      isBackgrounded: true,
      description: SERVE,
    });
    expect(await namesUnder(witness.dir)).not.toContain(`rows/${ROW}.json`);
    witness.close();

    expect(await seenOf(first, shell)).toEqual(LEFT_UNRESOLVED);
    first.witnesses.carried.forget(ROW);
    expect(first.witnesses.carried.listed().map((row) => row.taskId)).toEqual([ROW]);
    // The folder records no row and is kept all the same: it is what is left of the lost row's command.
    const kept = await namesUnder(witness.dir);
    expect(kept).toContain("owner.json");
    expect(kept.filter((name) => name.startsWith("launches/"))).toHaveLength(1);
    expect(kept.filter((name) => name.startsWith("bin") || name.startsWith(".agents"))).toEqual([]);

    first.witnesses.closeAll();
    const next = world.translator({ session: SESSION });
    await next.witnesses.takeOver(ASKED).taken;
    expect(next.witnesses.carried.rows()).toEqual([]);
    expect(isProcessRunning(shell.pid)).toBe(true);
    expect(await isThere(witness)).toBe(true);
  });
});

test("a folder made with no lease goes with its connection, and its rows do not go unsaid: each is shown as unresolved, known by its names, and nothing is signalled", async () => {
  await inCarriedWorld(async (world) => {
    const first = world.translator({ session: SESSION, lease: undefined });
    const witness = first.connect();
    const shell = await world.serve(witness, { callId: "call-a", rowId: ROW });
    witness.close();

    expect(await isThere(witness)).toBe(false);
    expect(await seenOf(first, shell)).toEqual(LEFT_UNRESOLVED);
    // What `agy` says of the row's names later may be of this command: they are still names of a carried row.
    expect(first.witnesses.carried.isCarriedName("call-a")).toBe(true);
    expect(first.witnesses.carried.isCarriedName("call-b")).toBe(false);
  });
});

test("a row that was told its end on its own connection is not shown again, recorded or not", async () => {
  await inCarriedWorld(async (world) => {
    const first = world.translator({ session: SESSION, lease: undefined });
    const witness = first.connect();
    await world.serve(witness, { callId: "call-a", rowId: ROW });
    witness.noteRowEnded?.(ROW);
    witness.close();

    expect(first.witnesses.carried.rows()).toEqual([]);
    expect(first.witnesses.carried.listed()).toEqual([]);
    expect(first.lines).not.toContain(SHOWN_UNRESOLVED);
  });
});

test("a row whose earlier record stands when a later write of it fails is left with no record at all: the earlier one is removed, the row is shown as unresolved once its connection closes, and a later translator is told nothing of it", async () => {
  await inCarriedWorld(async (world) => {
    const { first, witness } = connected(world);
    const shell = await world.serve(witness, { callId: "call-a", rowId: ROW });
    const record = `rows/${ROW}.json`;
    expect(await namesUnder(witness.dir)).toContain(record);
    // A record is written beside its place under a random name and renamed there. The name the next write draws is
    // taken already, so the file system itself refuses that write; nothing else of the folder is refused.
    const taken = "00000000-0000-4000-8000-00000000f00d";
    await Bun.write(`${witness.dir}/${record}.${taken}.tmp`, "");
    const random = crypto.randomUUID;
    crypto.randomUUID = (): typeof taken => taken;
    try {
      // What is known of the row's launch changed: no launch may be looked up for it by its name any more.
      witness.noteRow?.({
        rowId: ROW,
        toolUseId: "call-a",
        launchName: "call-a",
        launch: "unnamed",
        taskType: "local_bash",
        isBackgrounded: true,
        description: SERVE,
      });
    } finally {
      crypto.randomUUID = random;
    }
    // What the folder said of the row is of a state it is no longer in: it says nothing of the row now.
    expect(await namesUnder(witness.dir)).not.toContain(record);
    expect(first.lines.filter((line) => line.startsWith(NOT_RECORDED))).toEqual([
      expect.stringContaining("EEXIST"),
    ]);
    witness.close();

    expect(await seenOf(first, shell)).toEqual(LEFT_UNRESOLVED);
    first.witnesses.closeAll();
    const next = world.translator({ session: SESSION });
    await next.witnesses.takeOver(ASKED).taken;
    expect(next.witnesses.carried.rows()).toEqual([]);
    expect(isProcessRunning(shell.pid)).toBe(true);
  });
});

test("a connection that has no witness holds its rows under no folder: one still shown when it closes stays listed as a row whose launch was never recorded, its Stop is refused and nothing is watched, removed or made; one told its end is not shown", async () => {
  await inCarriedWorld(async (world) => {
    const first = world.translator({ session: SESSION, isOff: true });
    const { carried } = first.witnesses;
    const ended = "acp-task-00000000-0000-4000-8000-000000000002";
    const shown = { launch: undefined, taskType: "local_bash", isBackgrounded: true, description: SERVE };
    const witness = first.witnesses.start();
    const rows = first.witnesses.unwitnessed("generation-1");
    rows.noteRow({ ...shown, rowId: ROW, toolUseId: "call-a", launchName: "call-a" });
    rows.noteRow({ ...shown, rowId: ended, toolUseId: "call-b", launchName: "call-b" });
    rows.noteRowEnded(ended);
    const open = carried.rows();
    rows.close();
    carried.forget(ROW);

    expect({
      witness,
      open,
      rows: carried.rows().map((row) => row.rowId),
      listed: carried.listed(),
      state: await carried.stateOf(ROW),
      stop: await carried.stop(ROW),
      isWatched: carried.watch(ROW) !== undefined,
      isSaidUnresolved: first.lines.includes(SHOWN_UNRESOLVED),
      made: await namesUnder(world.root),
    }).toEqual({
      witness: undefined,
      open: [],
      rows: [ROW],
      listed: [{ taskId: ROW, taskType: "local_bash", description: SERVE }],
      state: {
        kind: "unresolved",
        words: "State unknown: its launch was not recorded, so it could not be verified.",
      },
      stop: { outcome: "unidentified" },
      isWatched: false,
      isSaidUnresolved: true,
      made: [],
    });
  });
});
