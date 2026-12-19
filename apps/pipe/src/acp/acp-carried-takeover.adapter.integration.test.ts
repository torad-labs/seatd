import { afterAll, expect, test } from "bun:test";
import { replacePrivateFileSync } from "../adapters/host-files/replace-file.adapter.ts";
import { LAUNCHER, NO_ONE, OTHER_LAUNCHER } from "./_acp-carried-fixtures.ts";
import {
  type CarriedWorld,
  inCarriedWorld,
  namesUnder,
  ownerIn,
  rowsOf,
  servingIn,
  taken,
} from "./_acp-carried-scene.ts";
import {
  announcedCommand,
  CONVERSATION,
  commandCall,
  isProcessRunning,
  recorded,
  waitReady,
} from "./_acp-launch-witness-scene.ts";
import { startShell } from "./_acp-owned-groups.ts";
import { type End, endEach, endOwned } from "./_acp-owned-processes.ts";
import type { AskedSession } from "./acp-carried-launches.policy.ts";
import type { FolderSession } from "./acp-carried-records.policy.ts";
import { launchBindingsOf } from "./acp-launch-bindings.adapter.ts";
import type { LaunchWitness } from "./acp-launch-witness.adapter.ts";

/*
 * How a launch witness's folder changes hands between real translators, with nothing given in place of any part: the
 * witnesses, the hook, the shims, the records, the host's own lease and process reads, and real shells. A folder has
 * one holder, the process that has its lease. It goes to another translator only once that process gave the lease
 * back or ended, and only for the same session; a holder that hangs keeps it. Anything else is left exactly as it
 * was, and what each case left running is asked of the system (`isProcessRunning`).
 */

afterAll(endOwned);

const ROW = "acp-task-00000000-0000-4000-8000-000000000001";
const SESSION: FolderSession = { id: "session-a", launcher: LAUNCHER };
const UNRELATED: FolderSession = { id: "session-z", launcher: OTHER_LAUNCHER };
/** It resumes the session, started by a launcher the host answered for: a resume under none takes nothing. */
const RESUMES: AskedSession = { ...NO_ONE, resumeId: SESSION.id, launcher: LAUNCHER };
const SWEEPS: AskedSession = { ...NO_ONE, resumeId: UNRELATED.id, launcher: OTHER_LAUNCHER };
const PRIVATE_FOLDER = 0o700;
const PRIVATE_FILE = 0o600;
const PERMISSIONS = 0o1000;
/** How many contenders ask for one folder at once. */
const CONTENDERS = 3;
/** How long a translator in a process of its own asks again for a folder it is not to have. */
const BRIEFLY_MS = 300;

async function modeOf(path: string): Promise<number> {
  return (await Bun.file(path).stat()).mode % PERMISSIONS;
}

/** The name of a witness's folder under the world's root of folders. */
function nameOf(world: CarriedWorld, witness: LaunchWitness): string {
  return witness.dir.slice(world.folders.length + 1);
}

/** A translator of `SESSION` with one command running on a connection of its own. */
function serving(world: CarriedWorld): ReturnType<typeof servingIn> {
  return servingIn(world, { session: SESSION, rowId: ROW });
}

test("a connection that closes with no row leaves no folder; one with a row keeps its records alone, private, and no word of its command", async () => {
  await inCarriedWorld(async (world) => {
    const translator = world.translator({ session: SESSION });
    const bare = translator.connect();
    const used = translator.connect();
    const shell = await world.serve(used, { callId: "call-a", rowId: ROW });
    bare.close();
    used.close();
    // Every folder is under this user's own root, which nobody else can enter, and nowhere else.
    expect(await modeOf(world.folders)).toBe(PRIVATE_FOLDER);
    const left = (await namesUnder(world.folders)).filter((name) => !name.includes("/"));
    expect(left.filter((name) => !name.endsWith(".lock"))).toEqual([nameOf(world, used)]);
    const kept = await namesUnder(used.dir);
    // The hook and the shims went with the connection: nothing can be launched from the folder again.
    const top = ["launches", "names", "owner.json", "rows", "unsignalled"];
    expect(kept.filter((name) => !name.includes("/"))).toEqual(top);
    expect(kept).toContain(`rows/${ROW}.json`);
    expect(await modeOf(used.dir)).toBe(PRIVATE_FOLDER);
    expect(await modeOf(`${used.dir}/owner.json`)).toBe(PRIVATE_FILE);
    expect(await modeOf(`${used.dir}/rows/${ROW}.json`)).toBe(PRIVATE_FILE);
    const files = kept.filter((name) => name.includes(".") || name.includes("/"));
    const texts = await Promise.all(
      files.map(async (name) => {
        const file = Bun.file(`${used.dir}/${name}`);
        if ((await file.stat()).isDirectory()) {
          return "";
        }
        return await file.text();
      }),
    );
    expect(texts.join("\n")).not.toContain("sleep");
    expect(isProcessRunning(shell.pid)).toBe(true);
  });
});

test("a folder is made where the translator's own environment says, whatever its agent's says, so the next translator finds it", async () => {
  await inCarriedWorld(async (world) => {
    const first = world.translator({ session: SESSION });
    // As a SessionStart hook would leave the environment the agent is started with.
    const witness = first.witnesses.start(
      Object.fromEntries([
        ["XDG_RUNTIME_DIR", `${world.root}/elsewhere`],
        ["TMPDIR", `${world.root}/elsewhere`],
        ["PATH", Bun.env.PATH],
      ]),
    );
    if (witness === undefined) {
      throw new Error("no launch witness could be made");
    }
    expect(witness.dir.startsWith(`${world.folders}/`)).toBe(true);
    const shell = await world.serve(witness, { callId: "call-a", rowId: ROW });
    first.witnesses.closeAll();
    const next = world.translator({ session: SESSION });
    await taken(next, RESUMES, ROW);
    expect(await next.witnesses.carried.stateOf(ROW)).toEqual({ kind: "restored" });
    expect(isProcessRunning(shell.pid)).toBe(true);
  });
});

test("a translator killed outright leaves its folder to the one that resumes its session, by that session's id alone", async () => {
  await inCarriedWorld(async (world) => {
    const dead = await world.process(SESSION);
    const witness = await dead.connect();
    const shell = await world.serve(witness, { callId: "call-a", rowId: ROW });
    // Killed with its folder as it was: nothing let go, the hook and shims still in place.
    await dead.kill();
    expect(await Bun.file(`${witness.dir}/.agents/hooks.json`).exists()).toBe(true);
    // Another launcher runs the session now, and no launcher at all need be known for a resume.
    const next = world.translator({ session: { id: SESSION.id, launcher: undefined } });
    await taken(next, RESUMES, ROW);
    expect(rowsOf(next)).toEqual([ROW]);
    expect(await next.witnesses.carried.stateOf(ROW)).toEqual({ kind: "restored" });
    expect(await Bun.file(`${witness.dir}/.agents/hooks.json`).exists()).toBe(false);
    expect(isProcessRunning(shell.pid)).toBe(true);
  });
});

test("when a translator is killed between hook announcement and shell shim arrival, the shim still records a v1 arrival and a resumed translator can Stop the command", async () => {
  await inCarriedWorld(async (world) => {
    const dead = await world.process(SESSION);
    const witness = await dead.connect();
    const callId = "call-after-death";
    const command = "echo ready; exec sleep 600";
    const announced = await announcedCommand(witness, commandCall(callId, command));
    const token = launchBindingsOf(witness, (): void => undefined).tokenOf?.(callId);
    if (token === undefined || token === "ambiguous") {
      throw new Error("expected a single launch binding before translator death");
    }
    witness.noteRow?.({
      rowId: ROW,
      toolUseId: callId,
      launchName: callId,
      launch: token,
      taskType: "local_bash",
      isBackgrounded: true,
      description: command,
    });
    await dead.kill();
    expect(await Bun.file(`${witness.dir}/rows/${ROW}.json`).exists()).toBe(true);
    // A deferred hook firing after translator death still succeeds via the on-disk fallback.
    const deferred = await announcedCommand(witness, commandCall("call-deferred-hook", "printf deferred"));
    expect(deferred).toContain("printf deferred");
    // The shell shim invokes --acp-launch-start after translator death and records a v1 arrival, not unversioned.
    const pathVar = "PATH";
    const convVar = "ANTIGRAVITY_CONVERSATION_ID";
    const ends: End[] = [];
    try {
      const shell = startShell(ends, ["bash", "-c", announced], {
        env: {
          ...Bun.env,
          [pathVar]: `${witness.binDir}:${Bun.env.PATH ?? ""}`,
          [convVar]: CONVERSATION,
        },
      });
      await waitReady(shell);
      await recorded(witness, callId);
      const next = world.translator({ session: { id: SESSION.id, launcher: undefined } });
      await taken(next, RESUMES, ROW);
      expect(await next.witnesses.carried.stateOf(ROW)).toEqual({ kind: "restored" });
      expect(isProcessRunning(shell.pid)).toBe(true);
      const stopped = await next.witnesses.carried.stop(ROW);
      expect(stopped?.outcome).toBe("stopped");
      expect(isProcessRunning(shell.pid)).toBe(false);
    } finally {
      endEach(ends);
    }
  });
});

test("a translator that only hangs keeps its folder: it is not taken and not swept, however long it hangs, until it ends", async () => {
  await inCarriedWorld(async (world) => {
    const hung = await world.process(SESSION);
    const witness = await hung.connect();
    const ended = await world.serve(witness, { callId: "call-a", rowId: ROW, command: "echo ready" });
    expect(await ended.exited).toBe(0);
    await hung.hang();
    const before = await namesUnder(witness.dir);
    // Its own session's next translator, and another session's, which would sweep a folder nobody held.
    const next = world.translator({ session: SESSION });
    await next.witnesses.takeOver(RESUMES).swept;
    const other = world.translator({ session: UNRELATED });
    await other.witnesses.takeOver(SWEEPS).swept;
    expect(rowsOf(next)).toEqual([]);
    expect(await next.witnesses.carried.whereIs(ROW)).toBe("elsewhere");
    expect(await namesUnder(witness.dir)).toEqual(before);
    await hung.kill();
    await taken(next, RESUMES, ROW);
    expect(await next.witnesses.carried.stateOf(ROW)).toEqual({ kind: "gone" });
  });
});

test.each([
  { label: "has no owner record", owner: undefined },
  { label: "has half an owner record, as a write cut short would leave", owner: "half" },
  { label: "has an owner record of the format before this one", owner: "older" },
] as const)(
  "a folder nobody holds that $label is never taken and never removed, by its own session or any other",
  async (given) => {
    await inCarriedWorld(async (world) => {
      const { first, witness, shell } = await serving(world);
      first.witnesses.closeAll();
      const text = await Bun.file(`${witness.dir}/owner.json`).text();
      await Bun.file(`${witness.dir}/owner.json`).delete();
      if (given.owner === "half") {
        replacePrivateFileSync(`${witness.dir}/owner.json`, text.slice(0, text.length / 2));
      } else if (given.owner === "older") {
        replacePrivateFileSync(`${witness.dir}/owner.json`, text.replace('"format":2', '"format":1'));
      }
      const before = await namesUnder(witness.dir);
      const next = world.translator({ session: SESSION });
      await next.witnesses.takeOver(RESUMES).swept;
      const other = world.translator({ session: UNRELATED });
      await other.witnesses.takeOver(SWEEPS).swept;
      expect(rowsOf(next)).toEqual([]);
      // Its row is recorded where nothing says whose the folder is: never "no such task", and never anybody's.
      expect(await next.witnesses.carried.whereIs(ROW)).toBe("unversioned");
      expect(await namesUnder(witness.dir)).toEqual(before);
      expect(isProcessRunning(shell.pid)).toBe(true);
    });
  },
);

test("of translators in processes of their own that ask for one folder at once, exactly one takes it, and the others take nothing while it runs", async () => {
  await inCarriedWorld(async (world) => {
    const { first, witness, shell } = await serving(world);
    const contenders = await Promise.all(Array.from({ length: CONTENDERS }, () => world.process(SESSION)));
    first.witnesses.closeAll();
    const held = await Promise.all(contenders.map((contender) => contender.takeOver(RESUMES)));
    expect(held.filter((rows) => rows.length > 0)).toEqual([[ROW]]);
    const winner = contenders[held.findIndex((rows) => rows.length > 0)];
    if (winner === undefined) {
      throw new Error("no contender took the folder");
    }
    // The folder has a holder that runs: nobody else takes it, and nobody sweeps it.
    const late = world.translator({ session: SESSION });
    await late.witnesses.takeOver(RESUMES).swept;
    expect(rowsOf(late)).toEqual([]);
    const others = contenders.filter((contender) => contender !== winner);
    expect(await Promise.all(others.map((other) => other.takeOver(RESUMES, BRIEFLY_MS)))).toEqual(
      others.map(() => []),
    );
    expect(await winner.rows()).toEqual([ROW]);
    expect((await ownerIn(witness))?.session).toEqual(SESSION);
    // The winner ends, and the folder goes on to the next that asks: nothing of it was lost in the contest.
    await winner.kill();
    await taken(late, RESUMES, ROW);
    expect(await late.witnesses.carried.stateOf(ROW)).toEqual({ kind: "restored" });
    expect(isProcessRunning(shell.pid)).toBe(true);
  });
});
