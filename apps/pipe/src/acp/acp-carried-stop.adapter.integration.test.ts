import { afterAll, expect, test } from "bun:test";
import { ofThisPlatform } from "@seatd/host/_platform-tests";
import { replacePrivateFileSync } from "../adapters/host-files/replace-file.adapter.ts";
import { hostBootId, hostProcesses } from "../composition/platform.ts";
import { LAUNCHER, NO_ONE } from "./_acp-carried-fixtures.ts";
import { inCarriedWorld, type Translator, taken } from "./_acp-carried-scene.ts";
import { stopNamed, stopsUnder, tokenNamed } from "./_acp-launch-stops-scene.ts";
import { heard, isProcessRunning, ownGroup } from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import type { AskedSession } from "./acp-carried-launches.policy.ts";
import { type FolderSession, rowTextOf } from "./acp-carried-records.policy.ts";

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
const SESSION: FolderSession = { id: "session-a", launcher: LAUNCHER };
/** It resumes the session, started by a launcher the host answered for: a resume under none takes nothing. */
const ASKED: AskedSession = { ...NO_ONE, resumeId: SESSION.id, launcher: LAUNCHER };
/** One call id, as `agy` gives the first call of each conversation the same one. */
const CALL = "call-a";

/** Says each stop signal it is sent, and goes on. */
const COUNTING = "trap 'echo term' TERM; echo ready; while :; do sleep 0.05; done";
/** Long enough for a signal that was sent to have ended the shell. */
const SETTLE_MS = 300;
/** A stop given this long answers a command that does not end as still running, at once. */
const AT_ONCE_MS = 20;
/** A carried row whose earlier Stop's history was lost. */
const LOST_STATE = {
  kind: "unresolved",
  words: "State unknown: what an earlier Stop did to it was lost, so it is not stopped again.",
} as const;

function carriedOf(translator: Translator): Translator["witnesses"]["carried"] {
  return translator.witnesses.carried;
}

test("a row record of another connection's generation is not a row of the folder it lies in: it is not listed, its Stop reaches nothing, and the folder it lies in is no longer known whole", async () => {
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
      launch: undefined,
      taskType: "local_bash",
      isBackgrounded: true,
    });
    replacePrivateFileSync(`${after.dir}/rows/${FORGED_ROW}.json`, stale);
    before.close();
    after.close();
    const carried = carriedOf(translator);
    expect(carried.rows().map((row) => row.rowId)).toEqual([ROW, LATER_ROW]);
    // What lies under the forged id is no row to show, and is not nothing either: it is not known.
    expect(await carried.stateOf(FORGED_ROW)).toMatchObject({ kind: "unresolved" });
    expect(await carried.stop(FORGED_ROW)).toEqual({ outcome: "unverified" });
    expect(carried.watch(FORGED_ROW)).toBeUndefined();
    expect(await carried.whereIs(FORGED_ROW)).toBe("unversioned");
    // The folder it lies in holds a record nobody here wrote, so nothing is done through that folder's own row;
    // the other folder is as it was.
    expect(await carried.stop(LATER_ROW)).toEqual({ outcome: "unverified" });
    expect(carried.watch(LATER_ROW)).toBeUndefined();
    expect(await carried.stateOf(ROW)).toEqual({ kind: "restored" });
    await Bun.sleep(SETTLE_MS);
    expect(isProcessRunning(old.pid)).toBe(true);
    expect(isProcessRunning(later.pid)).toBe(true);
  });
});

/** A Linux machine's pid space, named after the machine's own id: where another boot is a proven reboot. */
const MACHINE = "linux:0123456789abcdef0123456789abcdef:pid:[4026531836]";
const UNVERIFIED = {
  kind: "unresolved",
  words: "State unknown: it could not be verified whether this command still runs.",
} as const;
/** Another boot, named as a platform names one: text that is no boot's identity is not another boot. */
const ANOTHER_BOOT = "22222222-2222-4222-8222-222222222222";
/**
 * What another boot of that machine makes of the command. Its launch is recorded by the shim of the system the test
 * runs on, and a reboot retires only a launch recorded as a Linux machine records one: a Mac's is kept as unknown.
 */
const AFTER_REBOOT = ofThisPlatform({
  linux: { state: { kind: "gone" }, outcome: "none" },
  darwin: { state: UNVERIFIED, outcome: "unverified" },
} as const);

/** Where a launch was recorded, and what its row then says and answers here. */
const ELSEWHERE = [
  {
    label: "on another boot of the machine",
    origin: { pidDomain: MACHINE, bootId: ANOTHER_BOOT },
    ...AFTER_REBOOT,
  },
  // Every Mac's pid space has one name: another boot of it may be another Mac's, so nothing is said to have ended.
  {
    label: "on another boot of a Mac",
    origin: { pidDomain: "darwin", bootId: ANOTHER_BOOT },
    state: UNVERIFIED,
    outcome: "unverified",
  },
  {
    label: "on a boot nothing names",
    origin: { pidDomain: MACHINE, bootId: undefined },
    state: UNVERIFIED,
    outcome: "unverified",
  },
] as const;

test("a launch recorded on another boot, or on one nothing names, is never matched with a process of this one: nothing of its pid is signalled", async () => {
  for (const given of ELSEWHERE) {
    await inCarriedWorld(async (world) => {
      // The first translator ran where the record says; the pid and start it recorded name a process that runs here.
      const first = world.translator({ session: SESSION, host: given.origin });
      const witness = first.connect();
      const shell = await world.serve(witness, { callId: CALL, rowId: ROW });
      first.witnesses.closeAll();
      const next = world.translator({
        session: SESSION,
        host: { pidDomain: given.origin.pidDomain, bootId: hostBootId() },
      });
      await taken(next, ASKED, ROW);
      const carried = carriedOf(next);
      expect(
        carried.rows().map((row) => row.rowId),
        given.label,
      ).toEqual([ROW]);
      expect(await carried.stateOf(ROW), given.label).toEqual(given.state);
      expect(await carried.stop(ROW), given.label).toEqual({ outcome: given.outcome });
      expect(carried.watch(ROW), given.label).toBeUndefined();
      expect(isProcessRunning(shell.pid), given.label).toBe(true);
    });
  }
});

test("a command that outlives its Stop is sent the signal once, whichever connection or translator the next Stop comes through", async () => {
  await inCarriedWorld(async (world) => {
    const first = world.translator({ session: SESSION });
    const witness = first.connect();
    const shell = await world.serve(witness, { callId: CALL, rowId: ROW, command: COUNTING });
    const endGroup = ownGroup(process, shell);
    try {
      const said = heard(shell);
      // The connection the command was started on stops it, as Desktop's Stop does while its `agy` is open.
      const live = stopsUnder({
        witnessDir: witness.dir,
        facts: hostProcesses,
        observeMs: AT_ONCE_MS,
      });
      expect(await stopNamed(live, CALL)).toMatchObject({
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
      await taken(next, ASKED, ROW);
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

/** What is lost of a stopped launch's folder before the translator that resumes the session reads it. */
const LOST_HISTORY = [
  {
    lost: "its stop's mark alone, moved aside",
    lose: async (dir: string, token: string): Promise<void> => {
      await Bun.$`mv ${dir}/signalled/${token} ${dir}/mark-moved-aside`.quiet();
    },
  },
  {
    lost: "the folder's whole record of the stop, as a restore from before it leaves it",
    lose: async (dir: string, token: string): Promise<void> => {
      await Bun.$`rm ${dir}/signalled/${token}`.quiet();
      replacePrivateFileSync(`${dir}/unsignalled/${token}`, "");
    },
  },
] as const;

test("a carried command whose earlier Stop's history was lost is shown as unknown, and its Stop sends nothing", async () => {
  await Promise.all(
    LOST_HISTORY.map(({ lost, lose }) =>
      inCarriedWorld(async (world) => {
        const first = world.translator({ session: SESSION });
        const witness = first.connect();
        const shell = await world.serve(witness, { callId: CALL, rowId: ROW, command: COUNTING });
        const endGroup = ownGroup(process, shell);
        try {
          const said = heard(shell);
          const live = stopsUnder({ witnessDir: witness.dir, facts: hostProcesses, observeMs: AT_ONCE_MS });
          expect(await stopNamed(live, CALL)).toMatchObject({ outcome: "pending" });
          await said.until("term");
          const token = tokenNamed(live, CALL);
          live.close();
          witness.close();
          first.witnesses.closeAll();
          if (token === undefined || token === "ambiguous") {
            throw new Error("the stopped launch is bound to no one token");
          }
          await lose(witness.dir, token);
          const next = world.translator({ session: SESSION });
          await taken(next, ASKED, ROW);
          expect(await carriedOf(next).stateOf(ROW), lost).toEqual(LOST_STATE);
          expect(await carriedOf(next).stop(ROW), lost).toMatchObject({ outcome: "uncertain" });
          expect(isProcessRunning(shell.pid), lost).toBe(true);
          endGroup();
          expect(
            (await said.rest()).split("\n").filter((line) => line === "term"),
            lost,
          ).toHaveLength(1);
        } finally {
          endGroup();
        }
      }),
    ),
  );
});
