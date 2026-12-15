import { afterAll, expect, test } from "bun:test";
import { type CarriedWorld, inCarriedWorld, namesUnder, type Translator } from "./_acp-carried-scene.ts";
import { isProcessRunning, type Launched } from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import { runtimeEnvOf } from "./_acp-reconnect-scene.ts";
import { type FolderSession, ownerOf } from "./acp-carried-records.policy.ts";
import { createLaunchWitness, type LaunchWitness } from "./acp-launch-witness.adapter.ts";

/*
 * How a launch witness's folder changes hands between two real translators, with nothing given in place of any part:
 * the witnesses, the hook, the shims, the records, the host's process reads and real shells. A folder goes to another
 * translator only when its holder let it go or is verified dead, and only for the same session; anything else is left
 * exactly as it was, and what each case left running is asked of the system (`isProcessRunning`).
 */

afterAll(endOwned);

const ROW = "acp-task-00000000-0000-4000-8000-000000000001";
const OTHER_ROW = "acp-task-00000000-0000-4000-8000-000000000002";
const HOST_SESSION = "local_00000000-0000-4000-8000-00000000000a";
const OTHER_HOST_SESSION = "local_00000000-0000-4000-8000-00000000000b";
const SESSION: FolderSession = { id: "session-a", hostSessionId: HOST_SESSION };
/** The session a clear begins: another id of its own, under the same Desktop session. */
const CLEARED: FolderSession = { id: "session-b", hostSessionId: HOST_SESSION };
const UNRELATED: FolderSession = { id: "session-z", hostSessionId: OTHER_HOST_SESSION };
const PRIVATE_FOLDER = 0o700;
const PRIVATE_FILE = 0o600;
const PERMISSIONS = 0o1000;

async function modeOf(path: string): Promise<number> {
  return (await Bun.file(path).stat()).mode % PERMISSIONS;
}

function rowsOf(translator: Translator): readonly string[] {
  return translator.witnesses.carried.rows().map((row) => row.rowId);
}

async function ownerIn(witness: LaunchWitness): Promise<ReturnType<typeof ownerOf>> {
  return ownerOf(await Bun.file(`${witness.dir}/owner.json`).text());
}

/** A translator of `SESSION` with one command running on a connection of its own. */
async function serving(
  world: CarriedWorld,
  options: Parameters<CarriedWorld["translator"]>[0] = { session: SESSION },
): Promise<{ readonly first: Translator; readonly witness: LaunchWitness; readonly shell: Launched }> {
  const first = world.translator(options);
  const witness = first.connect();
  const shell = await world.serve(witness, { callId: "call-a", rowId: ROW });
  return { first, witness, shell };
}

test("a connection that closes with no row leaves no folder; one with a row keeps its records alone, private, and no word of its command", async () => {
  await inCarriedWorld(async (world) => {
    const translator = world.translator({ session: SESSION });
    const bare = translator.connect();
    const used = translator.connect();
    const shell = await world.serve(used, { callId: "call-a", rowId: ROW });
    bare.close();
    used.close();
    expect(await namesUnder(world.root)).not.toContain(bare.dir.slice(world.root.length + 1));
    const kept = await namesUnder(used.dir);
    // The hook and the shims went with the connection: nothing can be launched from the folder again.
    expect(kept.filter((name) => !name.includes("/"))).toEqual(["launches", "names", "owner.json", "rows"]);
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

test("a translator that ends lets go of the folders it keeps, and one of the same Desktop session takes them: the same row, its command verified", async () => {
  await inCarriedWorld(async (world) => {
    const { first, witness, shell } = await serving(world);
    first.witnesses.closeAll();
    expect((await ownerIn(witness))?.isReleased).toBe(true);
    const next = world.translator({ session: CLEARED });
    next.witnesses.takeOver({ resumeId: undefined, hostSessionId: HOST_SESSION });
    expect(rowsOf(next)).toEqual([ROW]);
    expect(await next.witnesses.carried.stateOf(ROW)).toEqual({ kind: "restored" });
    expect(next.lines).toEqual([expect.stringContaining("took over the commands of connection")]);
    // The folder is the next translator's now, of the session it runs; the connection it was made for is unchanged.
    const owner = await ownerIn(witness);
    expect(owner?.session).toEqual(CLEARED);
    expect(owner?.isReleased).toBe(false);
    expect(owner?.generation).toBe(witness.generation);
    // Taking over again finds nothing more to take.
    next.witnesses.takeOver({ resumeId: undefined, hostSessionId: HOST_SESSION });
    expect(rowsOf(next)).toEqual([ROW]);
    expect(isProcessRunning(shell.pid)).toBe(true);
  });
});

test("a translator verified dead leaves its folder to the one that resumes its session, by that session's id alone", async () => {
  await inCarriedWorld(async (world) => {
    const dead = world.standIn();
    const { witness, shell } = await serving(world, { session: SESSION, self: dead.self });
    // Killed with its folder as it was: nothing let go, the hook and shims still in place.
    await dead.end();
    const next = world.translator({ session: SESSION });
    next.witnesses.takeOver({ resumeId: SESSION.id, hostSessionId: undefined });
    expect(rowsOf(next)).toEqual([ROW]);
    expect(await next.witnesses.carried.stateOf(ROW)).toEqual({ kind: "restored" });
    expect(await Bun.file(`${witness.dir}/.agents/hooks.json`).exists()).toBe(false);
    expect(isProcessRunning(shell.pid)).toBe(true);
  });
});

test.each([
  {
    label: "its holder still runs and has not let it go",
    isLetGo: false,
    asked: SESSION.id,
    host: HOST_SESSION,
  },
  { label: "it is another session's", isLetGo: true, asked: UNRELATED.id, host: OTHER_HOST_SESSION },
  { label: "the translator names no session", isLetGo: true, asked: undefined, host: undefined },
])(
  "a folder is left exactly as it was when $label, and its row is said to be held elsewhere",
  async (given) => {
    await inCarriedWorld(async (world) => {
      const { first, witness, shell } = await serving(world);
      if (given.isLetGo) {
        first.witnesses.closeAll();
      }
      const before = await Bun.file(`${witness.dir}/owner.json`).text();
      const other = world.translator({ session: UNRELATED });
      await other.witnesses.takeOver({ resumeId: given.asked, hostSessionId: given.host }).swept;
      expect(rowsOf(other)).toEqual([]);
      expect(await other.witnesses.carried.stop(ROW)).toBeUndefined();
      expect(other.witnesses.carried.isHeldElsewhere(ROW)).toBe(true);
      expect(other.witnesses.carried.isHeldElsewhere(OTHER_ROW)).toBe(false);
      expect(await Bun.file(`${witness.dir}/owner.json`).text()).toBe(before);
      expect(isProcessRunning(shell.pid)).toBe(true);
    });
  },
);

test("a folder with no owner record, as an older build left it, is never taken and never removed", async () => {
  await inCarriedWorld(async (world) => {
    const old = createLaunchWitness({
      env: runtimeEnvOf(world.root),
      isScheduleDenied: false,
      log: (): void => undefined,
    });
    if (old === undefined) {
      throw new Error("no launch witness could be made");
    }
    const shell = await world.serve(old, { callId: "call-a", rowId: ROW });
    const before = await namesUnder(old.dir);
    const next = world.translator({ session: SESSION });
    await next.witnesses.takeOver({ resumeId: SESSION.id, hostSessionId: HOST_SESSION }).swept;
    expect(rowsOf(next)).toEqual([]);
    expect(next.witnesses.carried.isHeldElsewhere(ROW)).toBe(false);
    expect(await namesUnder(old.dir)).toEqual(before);
    expect(isProcessRunning(shell.pid)).toBe(true);
  });
});

test("of two translators that would take one folder, one does: a folder another has claimed is not touched, and one taken is held", async () => {
  await inCarriedWorld(async (world) => {
    const { first, witness, shell } = await serving(world);
    first.witnesses.closeAll();
    const asked = { resumeId: SESSION.id, hostSessionId: HOST_SESSION };
    // Another translator is taking the folder at this moment: its claim is in place.
    await Bun.write(`${witness.dir}/claim`, "");
    const late = world.translator({ session: SESSION });
    await late.witnesses.takeOver(asked).swept;
    expect(rowsOf(late)).toEqual([]);
    expect((await ownerIn(witness))?.isReleased).toBe(true);
    await Bun.file(`${witness.dir}/claim`).delete();
    const winner = world.translator({ session: SESSION });
    winner.witnesses.takeOver(asked);
    expect(rowsOf(winner)).toEqual([ROW]);
    // The folder has a holder that runs: nobody else takes it, and nobody sweeps it.
    await late.witnesses.takeOver(asked).swept;
    expect(rowsOf(late)).toEqual([]);
    expect(rowsOf(winner)).toEqual([ROW]);
    expect(await Bun.file(`${witness.dir}/claim`).exists()).toBe(false);
    expect(isProcessRunning(shell.pid)).toBe(true);
  });
});

test("a folder nobody holds is swept once every command it records is verified gone, and not before", async () => {
  await inCarriedWorld(async (world) => {
    const first = world.translator({ session: SESSION });
    const done = first.connect();
    const ended = await world.serve(done, { callId: "call-done", rowId: ROW, command: "echo ready" });
    const live = first.connect();
    const shell = await world.serve(live, { callId: "call-live", rowId: OTHER_ROW });
    expect(await ended.exited).toBe(0);
    first.witnesses.closeAll();
    const other = world.translator({ session: UNRELATED });
    await other.witnesses.takeOver({ resumeId: UNRELATED.id, hostSessionId: OTHER_HOST_SESSION }).swept;
    expect(await Bun.file(`${done.dir}/owner.json`).exists()).toBe(false);
    expect(await namesUnder(world.root)).not.toContain(done.dir.slice(world.root.length + 1));
    // The other folder records a command that still runs: it stays, for the translator that resumes its session.
    expect(await Bun.file(`${live.dir}/rows/${OTHER_ROW}.json`).exists()).toBe(true);
    expect(isProcessRunning(shell.pid)).toBe(true);
    const resumed = world.translator({ session: SESSION });
    resumed.witnesses.takeOver({ resumeId: SESSION.id, hostSessionId: HOST_SESSION });
    expect(rowsOf(resumed)).toEqual([OTHER_ROW]);
  });
});
