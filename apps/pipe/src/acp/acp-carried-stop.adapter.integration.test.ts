import { afterAll, expect, test } from "bun:test";
import { hostBootId, hostPidDomain, hostProcesses } from "../composition/platform.ts";
import { inCarriedWorld, launchFileOf, type Translator } from "./_acp-carried-scene.ts";
import { CONVERSATION, heard, isProcessRunning, ownGroup, STEP } from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import type { AskedSession } from "./acp-carried-launches.policy.ts";
import { type FolderSession, ownerOf, ownerTextOf, rowTextOf } from "./acp-carried-records.policy.ts";
import { witnessLaunchesOf } from "./acp-command-stop.adapter.ts";

/*
 * A Stop of a command that outlived its connection, with its real parts: two real witnesses, the hook, the shims,
 * real shells and the host's own process reads. The command is reached by its row alone. A row whose command is not
 * verified as the very process its launch record names, running where the record was made, is refused with the
 * reason and signals nothing; and no row's Stop reaches another connection's command, whatever ids the two share.
 * What each case left running is asked of the system (`isProcessRunning`).
 */

afterAll(endOwned);

const ROW = "acp-task-00000000-0000-4000-8000-000000000001";
const LATER_ROW = "acp-task-00000000-0000-4000-8000-000000000002";
const FORGED_ROW = "acp-task-00000000-0000-4000-8000-000000000003";
const HOST_SESSION = "local_00000000-0000-4000-8000-00000000000a";
const SESSION: FolderSession = { id: "session-a", hostSessionId: HOST_SESSION };
const ASKED: AskedSession = { resumeId: SESSION.id, hostSessionId: HOST_SESSION };
/** One call id, as `agy` gives the first call of each conversation the same one. */
const CALL = "call-a";
/** What a stop that saw its command end answers: the names the command's launch is recorded under. */
const STOPPED = { outcome: "stopped", knownAs: [CALL, `${CONVERSATION}/task-${STEP}`] } as const;

/** Says each stop signal it is sent, and goes on. */
const COUNTING = "trap 'echo term' TERM; echo ready; while :; do sleep 0.05; done";
/** A stop given this long answers a command that does not end as still running, at once. */
const AT_ONCE_MS = 20;

function carriedOf(translator: Translator): Translator["witnesses"]["carried"] {
  return translator.witnesses.carried;
}

test("two connections' commands of one call id are two rows: a Stop of either ends its own command, seen to end, and never the other's", async () => {
  await inCarriedWorld(async (world) => {
    const translator = world.translator({ session: SESSION });
    const before = translator.connect();
    const old = await world.serve(before, { callId: CALL, rowId: ROW });
    before.close();
    const after = translator.connect();
    const later = await world.serve(after, { callId: CALL, rowId: LATER_ROW });
    after.close();
    const carried = carriedOf(translator);
    expect(carried.rows().map((row) => [row.rowId, row.toolUseId, row.generation])).toEqual([
      [ROW, CALL, before.generation],
      [LATER_ROW, CALL, after.generation],
    ]);
    expect(before.generation).not.toBe(after.generation);

    expect(await carried.stop(ROW)).toEqual(STOPPED);
    // Stopped was said of an exit already seen, and of that command's alone.
    expect(isProcessRunning(old.pid)).toBe(false);
    await old.exited;
    expect(old.signalCode).toBe("SIGTERM");
    expect(isProcessRunning(later.pid)).toBe(true);
    expect(await carried.stateOf(LATER_ROW)).toEqual({ kind: "restored" });
    // A second Stop of the row finds its command gone, and still signals nothing of the other's.
    expect(await carried.stop(ROW)).toEqual({ outcome: "none" });
    expect(await carried.stateOf(ROW)).toEqual({ kind: "gone" });
    expect(isProcessRunning(later.pid)).toBe(true);

    expect(await carried.stop(LATER_ROW)).toEqual(STOPPED);
    await later.exited;
    expect(later.signalCode).toBe("SIGTERM");
  });
});

test("a row record of another connection's generation is not a row of the folder it lies in: it is not listed, and its Stop reaches nothing", async () => {
  await inCarriedWorld(async (world) => {
    const translator = world.translator({ session: SESSION });
    const before = translator.connect();
    const old = await world.serve(before, { callId: CALL, rowId: ROW });
    const after = translator.connect();
    const later = await world.serve(after, { callId: CALL, rowId: LATER_ROW });
    // A record that names the later connection's launch under the earlier connection's generation.
    const stale = rowTextOf({
      generation: before.generation,
      rowId: FORGED_ROW,
      toolUseId: CALL,
      launchName: CALL,
      taskType: "local_bash",
      isBackgrounded: true,
    });
    await Bun.write(`${after.dir}/rows/${FORGED_ROW}.json`, stale);
    before.close();
    after.close();
    const carried = carriedOf(translator);
    expect(carried.rows().map((row) => row.rowId)).toEqual([ROW, LATER_ROW]);
    expect(await carried.stateOf(FORGED_ROW)).toBeUndefined();
    expect(await carried.stop(FORGED_ROW)).toBeUndefined();
    expect(carried.watch(FORGED_ROW)).toBeUndefined();
    expect(isProcessRunning(old.pid)).toBe(true);
    expect(isProcessRunning(later.pid)).toBe(true);
  });
});

test("a folder whose owner record names another translator is this one's no longer: its row is dropped, and its Stop reaches nothing", async () => {
  await inCarriedWorld(async (world) => {
    const translator = world.translator({ session: SESSION });
    const witness = translator.connect();
    const shell = await world.serve(witness, { callId: CALL, rowId: ROW });
    witness.close();
    const carried = carriedOf(translator);
    expect(carried.rows().map((row) => row.rowId)).toEqual([ROW]);
    const owner = ownerOf(await Bun.file(`${witness.dir}/owner.json`).text());
    if (owner === undefined) {
      throw new Error("the folder has no owner record");
    }
    // As another translator's taking the folder would leave it.
    const taken = { ...owner, holder: { ...owner.holder, epoch: "0".repeat(owner.holder.epoch.length) } };
    await Bun.write(`${witness.dir}/owner.json`, ownerTextOf(taken));
    expect(await carried.stop(ROW)).toBeUndefined();
    expect(carried.rows()).toEqual([]);
    expect(isProcessRunning(shell.pid)).toBe(true);
  });
});

test("a carried command whose launch an older build recorded is shown as unknown: its Stop says so, signals nothing, and never calls it gone", async () => {
  await inCarriedWorld(async (world) => {
    const first = world.translator({ session: SESSION });
    const witness = first.connect();
    const shell = await world.serve(witness, { callId: CALL, rowId: ROW });
    // The very shell, by its true pid and start, as the shim of an earlier build recorded it: with no version.
    const launch = launchFileOf(witness, CALL);
    await Bun.write(launch.path, `${shell.pid} ${launch.start}\n`);
    first.witnesses.closeAll();
    const next = world.translator({ session: SESSION });
    next.witnesses.takeOver(ASKED);
    const carried = carriedOf(next);
    expect(await carried.stateOf(ROW)).toEqual({
      kind: "unresolved",
      words: "State unknown: its record is from an older build, so it could not be verified.",
    });
    expect(await carried.stop(ROW)).toEqual({ outcome: "unversioned" });
    expect(carried.watch(ROW)).toBeUndefined();
    expect(carried.rows().map((row) => row.rowId)).toEqual([ROW]);
    expect(isProcessRunning(shell.pid)).toBe(true);
  });
});

test.each([
  {
    label: "on another boot of the machine",
    origin: { pidDomain: hostPidDomain(), bootId: "another-boot" },
    state: { kind: "gone" },
    outcome: "none",
  },
  {
    label: "on a boot nothing names",
    origin: { pidDomain: hostPidDomain(), bootId: undefined },
    state: {
      kind: "unresolved",
      words: "State unknown: it could not be verified whether this command still runs.",
    },
    outcome: "unverified",
  },
])(
  "a launch recorded $label is never matched with a process of this one: nothing of its pid is signalled",
  async (given) => {
    await inCarriedWorld(async (world) => {
      // The first translator ran where the record says; the pid and start it recorded name a process that runs here.
      const first = world.translator({ session: SESSION, host: given.origin });
      const witness = first.connect();
      const shell = await world.serve(witness, { callId: CALL, rowId: ROW });
      first.witnesses.closeAll();
      const next = world.translator({
        session: SESSION,
        host: { pidDomain: hostPidDomain(), bootId: hostBootId() },
      });
      next.witnesses.takeOver(ASKED);
      const carried = carriedOf(next);
      expect(carried.rows().map((row) => row.rowId)).toEqual([ROW]);
      expect(await carried.stateOf(ROW)).toEqual(given.state);
      expect(await carried.stop(ROW)).toEqual({ outcome: given.outcome });
      expect(carried.watch(ROW)).toBeUndefined();
      expect(isProcessRunning(shell.pid)).toBe(true);
    });
  },
);

test("a command that outlives its Stop is sent the signal once, whichever connection or translator the next Stop comes through", async () => {
  await inCarriedWorld(async (world) => {
    const first = world.translator({ session: SESSION });
    const witness = first.connect();
    const shell = await world.serve(witness, { callId: CALL, rowId: ROW, command: COUNTING });
    const endGroup = ownGroup(process, shell);
    try {
      const said = heard(shell);
      // The connection the command was started on stops it, as Desktop's Stop does while its `agy` is open.
      const live = witnessLaunchesOf({
        witnessDir: witness.dir,
        facts: hostProcesses,
        observeMs: AT_ONCE_MS,
      });
      expect(await live.stopCommand({ taskId: CALL, command: COUNTING })).toMatchObject({
        outcome: "pending",
      });
      await said.until("term");
      live.close();
      // Its `agy` is lost: the next Stop comes through the folder the translator kept.
      witness.close();
      expect(await carriedOf(first).stop(ROW)).toMatchObject({ outcome: "pending" });
      // The translator ends, and the one that resumes the session is asked again.
      first.witnesses.closeAll();
      const next = world.translator({ session: SESSION });
      next.witnesses.takeOver(ASKED);
      expect(await carriedOf(next).stop(ROW)).toMatchObject({ outcome: "pending" });
      expect(isProcessRunning(shell.pid)).toBe(true);
      // The test's own end of it, long after every stop answered: nothing of seatd-pipe's forced it.
      endGroup();
      expect((await said.rest()).split("\n").filter((line) => line === "term")).toHaveLength(1);
    } finally {
      endGroup();
    }
  });
});
