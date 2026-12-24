import { afterAll, expect, test } from "bun:test";
import { LAUNCHER, NO_ONE } from "./_acp-carried-fixtures.ts";
import { inCarriedWorld, run, type Translator, taken } from "./_acp-carried-scene.ts";
import { CONVERSATION, isProcessRunning, type Launched, STEP } from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import type { AskedSession } from "./acp-carried-launches.policy.ts";
import type { FolderSession } from "./acp-carried-records.policy.ts";
import { parseJsonRecordLine, stringField } from "./acp-json.policy.ts";
import { launchBindingsOf } from "./acp-launch-bindings.adapter.ts";
import type { LaunchWitness } from "./acp-launch-witness.adapter.ts";

/*
 * Whose a launch is when more than one row lays claim to it, with the real witnesses, hook, shims, leases, shells and
 * the host's own process reads. A launch is one invocation's. Rows of two invocations that claim one launch make it
 * nobody's, whichever of them was bound to it on its connection and whichever is asked about first, and it stays
 * nobody's when one of them is gone or the refusal could not be written. The refusal is one record of the launch,
 * and no row's record is rewritten for it (`acp-carried-refusal.adapter.integration.test.ts` leaves the folder in
 * each state a resumed session could find). Rows are one invocation's by what their
 * records say of it, never by a name they share: the two rows of one invocation are that invocation's and its launch
 * is theirs, and two rows that do not say, or say two invocations, are two claimants under any name. And a launch is
 * no row's while what another row waits for its launch by cannot be read whole: that row may claim it.
 */

afterAll(endOwned);

const ROW = "acp-task-00000000-0000-4000-8000-000000000001";
const OTHER_ROW = "acp-task-00000000-0000-4000-8000-000000000002";
const SESSION: FolderSession = { id: "session-a", launcher: LAUNCHER };
const ASKED: AskedSession = { ...NO_ONE, resumeId: SESSION.id, launcher: LAUNCHER };
const CALL = "call-a";
/** The task `agy` makes of the call the carried world's hook announces, at that hook's step. */
const TASK_OF_CALL = `${CONVERSATION}/task-${STEP}`;
/** Long enough for a signal that was sent to have ended the shell. */
const SETTLE_MS = 300;
/** A folder its owner may list and read, and nobody may write to. */
const NOT_WRITABLE = "500";
const OWNER_ONLY = "700";
const NOBODYS = {
  kind: "unresolved",
  words: "State unknown: more than one launch claims it, so it could not be verified.",
} as const;

/** What each row's record in the folder says of its launch, in the order of their ids. */
async function launchesSaidIn(witness: LaunchWitness): Promise<readonly (string | undefined)[]> {
  const names = await Array.fromAsync(new Bun.Glob("*.json").scan({ cwd: `${witness.dir}/rows` }));
  const texts = await Promise.all(
    names.toSorted().map((name) => Bun.file(`${witness.dir}/rows/${name}`).text()),
  );
  return texts.map((text) => stringField(parseJsonRecordLine(text.trim()), "launch"));
}

/** The launches the folder records as nobody's, by their tokens. */
async function refusedIn(witness: LaunchWitness): Promise<readonly string[]> {
  const names = await Array.fromAsync(new Bun.Glob("disputed/*").scan({ cwd: witness.dir }));
  return names.map((name) => name.slice("disputed/".length));
}

/** The record a witness's folder keeps of the launches announced under the task's name. */
function taskRecordOf(witness: LaunchWitness): string {
  return `${witness.dir}/names/task.${new Bun.CryptoHasher("sha256").update(TASK_OF_CALL).digest("hex")}`;
}

/** What the other row is recorded as, beside the call's row. */
interface OtherRow {
  readonly name: string;
  readonly isBound: boolean;
  /** Which invocation each row's record says it is of, the call's row first; neither says when none is given. */
  readonly invocations?: readonly [string, string];
  /** The record the other row waits by is cut short before the connection closes: its last line has no end. */
  readonly isNameCut?: boolean;
}

/**
 * One command running under a closed connection, and two rows that lay claim to its launch: the call's row, bound to
 * the launch, and another row recorded under `other.name`, bound to the same launch or to none.
 */
async function claimedTwice(
  translator: Translator,
  serve: (witness: LaunchWitness) => Promise<Launched>,
  other: OtherRow,
): Promise<{ readonly witness: LaunchWitness; readonly shell: Launched; readonly token: string }> {
  const witness = translator.connect();
  const shell = await serve(witness);
  const token = launchBindingsOf(witness, (): void => undefined).tokenOf?.(CALL);
  if (token === undefined || token === "ambiguous" || token === "unreadable") {
    throw new Error("the call's launch was not recorded");
  }
  let launch: string | undefined;
  if (other.isBound) {
    launch = token;
  }
  const shown = { taskType: "local_bash", isBackgrounded: true, description: "another row" };
  const [ofCall, ofOther] = other.invocations ?? [];
  if (ofCall !== undefined) {
    // The call's row is recorded again, as its connection records it: with which invocation it is of.
    witness.noteRow?.({
      ...shown,
      rowId: ROW,
      toolUseId: CALL,
      launchName: CALL,
      launch: token,
      invocation: ofCall,
    });
  }
  witness.noteRow?.({
    ...shown,
    rowId: OTHER_ROW,
    toolUseId: TASK_OF_CALL,
    launchName: other.name,
    launch,
    invocation: ofOther,
  });
  if (other.isNameCut === true) {
    const whole = await Bun.file(taskRecordOf(witness)).text();
    await Bun.write(taskRecordOf(witness), whole.slice(0, -1));
  }
  witness.close();
  return { witness, shell, token };
}

const ORDERS = [
  [ROW, OTHER_ROW],
  [OTHER_ROW, ROW],
] as const;

/** Which of the call's row and the other row was bound to the launch on their connection, and which is asked first. */
const CLAIMS = [
  { boundCall: true, boundOther: false },
  { boundCall: true, boundOther: true },
  // Each would be told by its name, and both names say this launch.
  { boundCall: false, boundOther: false },
].flatMap((bound) => ORDERS.map((order) => ({ ...bound, order })));

test("different names claiming one launch stay disputed after a row disappears and another translator takes over", async () => {
  await Promise.all(
    CLAIMS.map(({ boundCall, boundOther, order }) =>
      inCarriedWorld(async (world) => {
        const label = `call bound: ${boundCall}, other bound: ${boundOther}, first: ${order[0]}`;
        const first = world.translator({ session: SESSION });
        const { witness, shell, token } = await claimedTwice(
          first,
          (made) => world.serve(made, { callId: CALL, rowId: ROW, isBound: boundCall }),
          { name: TASK_OF_CALL, isBound: boundOther },
        );
        const { carried } = first.witnesses;
        const said = await launchesSaidIn(witness);
        const expected = [boundCall, boundOther].map((isBound: boolean): string => {
          if (isBound) {
            return token;
          }
          return "pending";
        });
        expect(said, label).toEqual(expected);

        for (const rowId of order) {
          expect(await carried.stateOf(rowId), label).toEqual(NOBODYS);
          expect(await carried.stop(rowId), label).toEqual({ outcome: "ambiguous" });
          expect(carried.watch(rowId), label).toBeUndefined();
          expect(carried.forget(rowId), label).toBe(false);
        }
        // The launch is recorded as nobody's, once; each row's record says what it said.
        expect(await refusedIn(witness)).toEqual([token]);
        expect(await launchesSaidIn(witness)).toEqual(said);
        expect(carried.rows().map((row) => row.rowId)).toEqual([ROW, OTHER_ROW]);

        // One of the two records goes: the launch is not the other row's for that.
        run("rm", `${witness.dir}/rows/${OTHER_ROW}.json`);
        expect(await carried.stop(ROW)).toEqual({ outcome: "unverified" });
        expect(carried.watch(ROW)).toBeUndefined();

        first.witnesses.closeAll();
        const next = world.translator({ session: SESSION });
        await taken(next, ASKED, ROW);
        expect(await next.witnesses.carried.stateOf(ROW)).toEqual(NOBODYS);
        expect(await next.witnesses.carried.stop(ROW)).toEqual({ outcome: "ambiguous" });
        expect(next.witnesses.carried.watch(ROW)).toBeUndefined();
        expect(await refusedIn(witness), label).toEqual([token]);
        await Bun.sleep(SETTLE_MS);
        expect(isProcessRunning(shell.pid), label).toBe(true);
      }),
    ),
  );
});

test("a launch that rows of two names claim is nobody's though the refusal cannot be written to the folder, and when one of the rows is gone after", async () => {
  await inCarriedWorld(async (world) => {
    const first = world.translator({ session: SESSION });
    const { witness, shell, token } = await claimedTwice(
      first,
      (made) => world.serve(made, { callId: CALL, rowId: ROW }),
      { name: TASK_OF_CALL, isBound: true },
    );
    const { carried } = first.witnesses;

    run("chmod", NOT_WRITABLE, witness.dir);
    try {
      expect(await carried.stop(ROW)).toEqual({ outcome: "ambiguous" });
      expect(carried.watch(ROW)).toBeUndefined();
    } finally {
      run("chmod", OWNER_ONLY, witness.dir);
    }
    // Nothing was written: the folder records no launch as nobody's, and each row's record still names the launch.
    expect(await refusedIn(witness)).toEqual([]);
    expect(await launchesSaidIn(witness)).toEqual([token, token]);
    expect(
      first.lines.filter((line) => line.includes("refusal could not be recorded")).length,
    ).toBeGreaterThan(0);

    run("rm", `${witness.dir}/rows/${OTHER_ROW}.json`);
    expect(await carried.stop(ROW)).toEqual({ outcome: "unverified" });
    expect(carried.watch(ROW)).toBeUndefined();
    await Bun.sleep(SETTLE_MS);
    expect(isProcessRunning(shell.pid)).toBe(true);
  });
});

test("the two rows of one invocation, which their records say they are, are its launch's: each is shown as running, and a Stop of either ends the command", async () => {
  await inCarriedWorld(async (world) => {
    const first = world.translator({ session: SESSION });
    const { witness, shell, token } = await claimedTwice(
      first,
      (made) => world.serve(made, { callId: CALL, rowId: ROW }),
      { name: CALL, isBound: true, invocations: [`${CALL}#1`, `${CALL}#1`] },
    );
    const { carried } = first.witnesses;

    expect(await carried.stateOf(ROW)).toEqual({ kind: "restored" });
    expect(await carried.stateOf(OTHER_ROW)).toEqual({ kind: "restored" });
    expect(await launchesSaidIn(witness)).toEqual([token, token]);
    expect(await carried.stop(OTHER_ROW)).toEqual({ outcome: "stopped" });
    await shell.exited;
    expect(shell.signalCode).toBe("SIGTERM");
  });
});

test("one name and launch cannot prove the rows share an invocation when their ids differ or are absent", async () => {
  for (const { label, invocations } of [
    { label: "whose records do not say which invocation each is of", invocations: undefined },
    { label: "of two invocations that bear the one name", invocations: [`${CALL}#1`, `${CALL}#2`] as const },
  ]) {
    await inCarriedWorld(async (world) => {
      const first = world.translator({ session: SESSION });
      const { witness, shell, token } = await claimedTwice(
        first,
        (made) => world.serve(made, { callId: CALL, rowId: ROW }),
        { name: CALL, isBound: true, ...(invocations !== undefined && { invocations }) },
      );
      const { carried } = first.witnesses;

      for (const rowId of [OTHER_ROW, ROW]) {
        expect(await carried.stateOf(rowId), label).toEqual(NOBODYS);
        expect(await carried.stop(rowId), label).toEqual({ outcome: "ambiguous" });
        expect(carried.watch(rowId), label).toBeUndefined();
      }
      expect(await refusedIn(witness), label).toEqual([token]);
      expect(await launchesSaidIn(witness), label).toEqual([token, token]);
      await Bun.sleep(SETTLE_MS);
      expect(isProcessRunning(shell.pid), label).toBe(true);
    });
  }
});

/** Who holds the folder when Desktop asks: the translator whose connection closed, or the one that took it over after. */
const HOLDERS = ["detached", "resumed"] as const;

const READINGS = HOLDERS.flatMap((holder) => ORDERS.map((order) => ({ holder, order })));

test("a torn task name withholds Stop from both rows, even after repair, for either holder", async () => {
  for (const { holder, order } of READINGS) {
    await inCarriedWorld(async (world) => {
      const first = world.translator({ session: SESSION });
      const { witness, shell } = await claimedTwice(
        first,
        (made) => world.serve(made, { callId: CALL, rowId: ROW }),
        { name: TASK_OF_CALL, isBound: false, isNameCut: true },
      );
      let { carried } = first.witnesses;
      if (holder === "resumed") {
        first.witnesses.closeAll();
        const next = world.translator({ session: SESSION });
        await taken(next, ASKED, ROW);
        ({ carried } = next.witnesses);
      }

      const path = taskRecordOf(witness);
      const cut = await Bun.file(path).text();
      for (const phase of ["cut", "repaired"]) {
        if (phase === "repaired") {
          await Bun.write(path, `${cut}\n`);
        }
        const label = `${holder}, first ${order[0]}, ${phase}`;
        for (const rowId of order) {
          expect(await carried.stop(rowId), label).toEqual({ outcome: "unverified" });
          expect(carried.watch(rowId), label).toBeUndefined();
        }
        expect(
          carried
            .rows()
            .map((row) => row.rowId)
            .toSorted(),
          label,
        ).toEqual([ROW, OTHER_ROW]);
      }
      await Bun.sleep(SETTLE_MS);
      expect(isProcessRunning(shell.pid), `${holder}: ${order[0]}`).toBe(true);
    });
  }
});
