import { afterAll, expect, test } from "bun:test";
import { LAUNCHER, NO_ONE } from "./_acp-carried-fixtures.ts";
import { type CarriedWorld, inCarriedWorld, type Translator, taken } from "./_acp-carried-scene.ts";
import { CONVERSATION, isProcessRunning, type Launched, STEP } from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import type { AskedSession } from "./acp-carried-launches.policy.ts";
import type { FolderSession } from "./acp-carried-records.policy.ts";
import { launchBindingsOf } from "./acp-launch-bindings.adapter.ts";
import type { LaunchWitness } from "./acp-launch-witness.adapter.ts";

/*
 * A launch found to be nobody's stays nobody's, whatever of the folder a translator that ends leaves behind and
 * whatever becomes of a row's record after. Two rows lay claim to one command's launch: the task's row of the first
 * use of a call, bound to the launch on its connection, and a row that waits under the call's own id and says no
 * invocation. A Stop is refused, the translator ends, and the folder is then left in each state a refusal could be
 * found in by the translator that resumes the session: each row's record as it was written at first, or as an
 * earlier build rewrote a refused row (naming no launch any more), with the launch's own record of the refusal there
 * or moved aside. In none of them does a Stop of either row reach the command. With the real witnesses, hook, shims,
 * leases, a real shell and the host's own process reads.
 */

afterAll(endOwned);

const WAITING_ROW = "acp-task-00000000-0000-4000-8000-000000000001";
const BOUND_ROW = "acp-task-00000000-0000-4000-8000-000000000002";
const SESSION: FolderSession = { id: "session-a", launcher: LAUNCHER };
const ASKED: AskedSession = { ...NO_ONE, resumeId: SESSION.id, launcher: LAUNCHER };
const CALL = "call-a";
/** The task `agy` makes of the call the carried world's hook announces, at that hook's step. */
const TASK_OF_CALL = `${CONVERSATION}/task-${STEP}`;
/** Long enough for a signal that was sent to have ended the shell. */
const SETTLE_MS = 300;
const AMBIGUOUS = { outcome: "ambiguous" } as const;

/** What a row's record is left as before the session is resumed. */
type RowLeft = "as first written" | "naming no launch";

interface Disputed {
  readonly witness: LaunchWitness;
  readonly shell: Launched;
  readonly token: string;
  /** Each row's record as it was first written, by row. */
  readonly written: ReadonlyMap<string, string>;
}

function rowFileOf(witness: LaunchWitness, rowId: string): string {
  return `${witness.dir}/rows/${rowId}.json`;
}

/** The launch's own record that it is nobody's. */
function refusalOf(disputed: Pick<Disputed, "witness" | "token">): string {
  return `${disputed.witness.dir}/disputed/${disputed.token}`;
}

/**
 * One command running under a closed connection, and the two rows that lay claim to its launch: the row that waits
 * under the call's id, and the task's row of the call's first use, bound to the launch.
 */
async function disputedIn(world: CarriedWorld, first: Translator): Promise<Disputed> {
  const witness = first.connect();
  const shell = await world.serve(witness, { callId: CALL, rowId: WAITING_ROW, isBound: false });
  const token = launchBindingsOf(witness, (): void => undefined).tokenOf?.(CALL);
  if (token === undefined || token === "ambiguous" || token === "unreadable") {
    throw new Error("the call's launch was not recorded");
  }
  witness.noteRow?.({
    rowId: BOUND_ROW,
    toolUseId: TASK_OF_CALL,
    launchName: TASK_OF_CALL,
    launch: token,
    invocation: `${CALL}#1`,
    taskType: "local_bash",
    isBackgrounded: true,
    description: "the task of the call's first use",
  });
  witness.close();
  const written = new Map<string, string>();
  for (const rowId of [WAITING_ROW, BOUND_ROW]) {
    written.set(rowId, await Bun.file(rowFileOf(witness, rowId)).text());
  }
  return { witness, shell, token, written };
}

/** Leaves a row's record as it was first written, or as a refusal that names no launch. */
async function leave(disputed: Disputed, rowId: string, left: RowLeft): Promise<void> {
  const first = disputed.written.get(rowId) ?? "";
  let text = first;
  if (left === "naming no launch") {
    const record: unknown = JSON.parse(first);
    if (typeof record !== "object" || record === null) {
      throw new Error(`the record of ${rowId} is no record`);
    }
    text = `${JSON.stringify({ ...record, launch: "conflict" })}\n`;
  }
  await Bun.write(rowFileOf(disputed.witness, rowId), text);
}

/** Every state the two rows' records can be left in: none, either or both rewritten, in the order written. */
const ROWS_LEFT: readonly { readonly waiting: RowLeft; readonly bound: RowLeft }[] = [
  { waiting: "as first written", bound: "as first written" },
  // The review's replay: the bound row refused and naming no launch, the waiting row back as it first was.
  { waiting: "as first written", bound: "naming no launch" },
  { waiting: "naming no launch", bound: "as first written" },
  { waiting: "naming no launch", bound: "naming no launch" },
];

test.each(ROWS_LEFT)(
  "a refused launch stays nobody's for the translator that resumes, the waiting row left $waiting and the bound row left $bound: a Stop of either row is refused, and the command runs on",
  async ({ waiting, bound }) => {
    await inCarriedWorld(async (world) => {
      const first = world.translator({ session: SESSION });
      const disputed = await disputedIn(world, first);
      expect(await first.witnesses.carried.stop(WAITING_ROW)).toEqual(AMBIGUOUS);
      first.witnesses.closeAll();

      await leave(disputed, WAITING_ROW, waiting);
      await leave(disputed, BOUND_ROW, bound);
      const next = world.translator({ session: SESSION });
      await taken(next, ASKED, WAITING_ROW);
      const { carried } = next.witnesses;
      for (const rowId of [WAITING_ROW, BOUND_ROW]) {
        expect(await carried.stop(rowId)).toEqual(AMBIGUOUS);
        expect(carried.watch(rowId)).toBeUndefined();
        expect(carried.forget(rowId)).toBe(false);
      }
      await Bun.sleep(SETTLE_MS);
      expect(isProcessRunning(disputed.shell.pid)).toBe(true);
    });
  },
);

test("a refusal writes one record, of the launch, and touches no row's record: there is no state between for a translator that ends part-way to leave", async () => {
  await inCarriedWorld(async (world) => {
    const first = world.translator({ session: SESSION });
    const disputed = await disputedIn(world, first);
    expect(await Bun.file(refusalOf(disputed)).exists()).toBe(false);
    expect(await first.witnesses.carried.stop(WAITING_ROW)).toEqual(AMBIGUOUS);
    expect(await first.witnesses.carried.stop(BOUND_ROW)).toEqual(AMBIGUOUS);
    expect(await Array.fromAsync(new Bun.Glob("disputed/*").scan({ cwd: disputed.witness.dir }))).toEqual([
      `disputed/${disputed.token}`,
    ]);
    for (const rowId of [WAITING_ROW, BOUND_ROW]) {
      expect(await Bun.file(rowFileOf(disputed.witness, rowId)).text()).toBe(
        disputed.written.get(rowId) ?? "",
      );
    }
    await Bun.sleep(SETTLE_MS);
    expect(isProcessRunning(disputed.shell.pid)).toBe(true);
  });
});

test("a refused launch whose own record of the refusal is moved aside is still nobody's for the translator that resumes: the rows go on saying what they claim, and it is recorded again", async () => {
  await inCarriedWorld(async (world) => {
    const first = world.translator({ session: SESSION });
    const disputed = await disputedIn(world, first);
    expect(await first.witnesses.carried.stop(BOUND_ROW)).toEqual(AMBIGUOUS);
    first.witnesses.closeAll();
    await Bun.$`mv ${refusalOf(disputed)} ${disputed.witness.dir}/refusal-moved-aside`.quiet();

    const next = world.translator({ session: SESSION });
    await taken(next, ASKED, WAITING_ROW);
    for (const rowId of [WAITING_ROW, BOUND_ROW]) {
      expect(await next.witnesses.carried.stop(rowId)).toEqual(AMBIGUOUS);
    }
    await Bun.sleep(SETTLE_MS);
    expect(isProcessRunning(disputed.shell.pid)).toBe(true);
    expect(await Bun.file(refusalOf(disputed)).exists()).toBe(true);
  });
});

test("a launch only its own invocation's row lays claim to is that row's, for the translator that resumes: nothing records it as nobody's, and a Stop ends the command", async () => {
  await inCarriedWorld(async (world) => {
    const first = world.translator({ session: SESSION });
    const witness = first.connect();
    const shell = await world.serve(witness, { callId: CALL, rowId: WAITING_ROW });
    witness.close();
    expect(await first.witnesses.carried.stateOf(WAITING_ROW)).toEqual({ kind: "restored" });
    first.witnesses.closeAll();

    const next = world.translator({ session: SESSION });
    await taken(next, ASKED, WAITING_ROW);
    expect(await Array.fromAsync(new Bun.Glob("disputed/*").scan({ cwd: witness.dir }))).toEqual([]);
    expect(await next.witnesses.carried.stop(WAITING_ROW)).toEqual({ outcome: "stopped" });
    await shell.exited;
    expect(shell.signalCode).toBe("SIGTERM");
  });
});
