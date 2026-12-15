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
 * the host's own process reads. A launch is one invocation's. Rows of two names that claim one launch make it
 * nobody's, whichever of them was bound to it on its connection and whichever is asked about first, and it stays
 * nobody's when one of them is gone or the refusal could not be written. The two rows of one invocation, which have
 * one name, are that invocation's and its launch is theirs.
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

/**
 * One command running under a closed connection, and two rows that lay claim to its launch: the call's row, bound to
 * the launch, and another row recorded under `otherName`, bound to the same launch or to none.
 */
async function claimedTwice(
  translator: Translator,
  serve: (witness: LaunchWitness) => Promise<Launched>,
  other: { readonly name: string; readonly isBound: boolean },
): Promise<{ readonly witness: LaunchWitness; readonly shell: Launched; readonly token: string }> {
  const witness = translator.connect();
  const shell = await serve(witness);
  const token = launchBindingsOf(witness, (): void => undefined).tokenOf?.(CALL);
  if (token === undefined || token === "ambiguous") {
    throw new Error("the call's launch was not recorded");
  }
  let launch: string | undefined;
  if (other.isBound) {
    launch = token;
  }
  witness.noteRow?.({
    rowId: OTHER_ROW,
    toolUseId: TASK_OF_CALL,
    launchName: other.name,
    launch,
    taskType: "local_bash",
    isBackgrounded: true,
    description: "another row",
  });
  witness.close();
  return { witness, shell, token };
}

test.each([
  {
    label: "one bound and the other not, the bound one asked first",
    isBound: false,
    order: [ROW, OTHER_ROW],
  },
  { label: "one bound and the other not, the other asked first", isBound: false, order: [OTHER_ROW, ROW] },
  { label: "both bound, the call's asked first", isBound: true, order: [ROW, OTHER_ROW] },
  { label: "both bound, the other asked first", isBound: true, order: [OTHER_ROW, ROW] },
])(
  "a launch that rows of two names claim, $label, is nobody's: no Stop or watch acts, neither row is forgotten, and it stays so when one row is gone and for the translator that takes the folder over",
  async ({ isBound, order }) => {
    await inCarriedWorld(async (world) => {
      const first = world.translator({ session: SESSION });
      const { witness, shell } = await claimedTwice(
        first,
        (made) => world.serve(made, { callId: CALL, rowId: ROW }),
        { name: TASK_OF_CALL, isBound },
      );
      const { carried } = first.witnesses;

      for (const rowId of order) {
        expect(await carried.stateOf(rowId)).toEqual(NOBODYS);
        expect(await carried.stop(rowId)).toEqual({ outcome: "ambiguous" });
        expect(carried.watch(rowId)).toBeUndefined();
        expect(carried.forget(rowId)).toBe(false);
      }
      expect(await launchesSaidIn(witness)).toEqual(["conflict", "conflict"]);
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
      await Bun.sleep(SETTLE_MS);
      expect(isProcessRunning(shell.pid)).toBe(true);
    });
  },
);

test("a launch that rows of two names claim is nobody's though the refusal cannot be written to the folder, and when one of the rows is gone after", async () => {
  await inCarriedWorld(async (world) => {
    const first = world.translator({ session: SESSION });
    const { witness, shell, token } = await claimedTwice(
      first,
      (made) => world.serve(made, { callId: CALL, rowId: ROW }),
      { name: TASK_OF_CALL, isBound: true },
    );
    const { carried } = first.witnesses;

    run("chmod", NOT_WRITABLE, `${witness.dir}/rows`);
    try {
      expect(await carried.stop(ROW)).toEqual({ outcome: "ambiguous" });
      expect(carried.watch(ROW)).toBeUndefined();
    } finally {
      run("chmod", OWNER_ONLY, `${witness.dir}/rows`);
    }
    // Nothing was written: each record still names the launch.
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

test("the two rows of one invocation, bound to its launch under its one name, are that launch's: each is shown as running, and a Stop of either ends the command", async () => {
  await inCarriedWorld(async (world) => {
    const first = world.translator({ session: SESSION });
    const { witness, shell, token } = await claimedTwice(
      first,
      (made) => world.serve(made, { callId: CALL, rowId: ROW }),
      { name: CALL, isBound: true },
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
