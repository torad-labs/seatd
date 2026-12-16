import { afterAll, expect, test } from "bun:test";
import { LAUNCHER, NO_ONE } from "./_acp-carried-fixtures.ts";
import { type CarriedWorld, inCarriedWorld, namesUnder, rowsOf, run, taken } from "./_acp-carried-scene.ts";
import { announcedCommand, commandCall, inScene, isProcessRunning } from "./_acp-launch-witness-scene.ts";
import { endOwned, ownChild } from "./_acp-owned-processes.ts";
import type { AskedSession } from "./acp-carried-launches.policy.ts";
import type { FolderSession } from "./acp-carried-records.policy.ts";

/*
 * An install replaces the program while translators and launchers of the build before it go on running, and the
 * hook and every later translator start from the new path. So this build's hook runs in folders the earlier build's
 * translator made, and this build's translator comes upon folders that one left. The earlier build here is the one
 * before any folder outlived its connection: its folder has a hook file, shims, names and launches and no more, sits
 * in the runtime folder itself, and is removed when its connection closes. Real folders, the real hook, real
 * translators and real commands; what the earlier build wrote is written here as its code writes it.
 */

afterAll(endOwned);

const PLAIN = { isScheduleDenied: false };
const ROW = "acp-task-00000000-0000-4000-8000-000000000001";
const SESSION: FolderSession = { id: "session-a", launcher: LAUNCHER };
const RESUMES: AskedSession = { ...NO_ONE, resumeId: SESSION.id, launcher: LAUNCHER };
const PERMISSIONS = 0o1000;
const OWNER_ONLY = 0o600;
/** Where a launch's token says its version; the earlier build's hook names every launch by a version-4 token. */
const VERSION_AT = 14;
const SECOND_MS = 1000;
/** A launch's token as the earlier build's translator and shim take one: hexadecimal, in five groups. */
const TOKEN = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;

function nameFileOf(name: string): string {
  return `names/call.${new Bun.CryptoHasher("sha256").update(name).digest("hex")}`;
}

/** Every file under `dir` with what it says, and every folder: what a translator that left it alone left. */
async function everythingIn(dir: string): Promise<readonly string[]> {
  const names = await namesUnder(dir);
  return await Promise.all(
    names.map(async (name) => {
      const file = Bun.file(`${dir}/${name}`);
      if ((await file.stat()).isDirectory()) {
        return `${name}/`;
      }
      return `${name}: ${await file.text()}`;
    }),
  );
}

/**
 * A folder as the earlier build's translator made it under `parent`, with one command running that its hook
 * announced and its shim recorded: an empty arrival file the shim appended `<pid> <seconds>` to, and one binding.
 */
async function earlierFolderIn(parent: string): Promise<{ readonly dir: string; readonly pid: number }> {
  const dir = `${parent}/seatd-pipe-launches-${crypto.randomUUID()}`;
  run("mkdir", "-p", "-m", "700", parent);
  run("mkdir", "-m", "700", dir, `${dir}/.agents`, `${dir}/bin`, `${dir}/names`, `${dir}/launches`);
  const child = Bun.spawn(["sleep", "60"], { stdout: "ignore", stderr: "ignore" });
  ownChild(child);
  const token = crypto.randomUUID();
  const records = [
    [".agents/hooks.json", "{}\n"],
    [`launches/${token}`, `${child.pid} ${Math.floor(Date.now() / SECOND_MS)}\n`],
    [nameFileOf("call-a"), `${token} call-a\n`],
  ] as const;
  await Promise.all(records.map(async ([name, text]) => await Bun.write(`${dir}/${name}`, text)));
  run("chmod", "600", ...records.map(([name]) => `${dir}/${name}`));
  return { dir, pid: child.pid };
}

/** Where a folder of the earlier build can be when this build's translator starts. */
const PLACES = [
  {
    place: "in the runtime folder, where that build made it",
    parentOf: (world: CarriedWorld): string => world.root,
  },
  { place: "moved among this build's own folders", parentOf: (world: CarriedWorld): string => world.folders },
] as const;

test.each(PLACES)(
  "a folder the earlier build's translator left, $place, with its command still running, is no folder of the session's for the translator that resumes it after the upgrade or a model switch: it shows no row of it, changes nothing in it and signals nothing, while the session's own folder is taken",
  async ({ parentOf }) => {
    await inCarriedWorld(async (world) => {
      // The session's own folder, made by this build: taking it over is what shows that the take-over ran.
      const first = world.translator({ session: SESSION });
      const shell = await world.serve(first.connect(), { callId: "call-a", rowId: ROW });
      first.witnesses.closeAll();
      const earlier = await earlierFolderIn(parentOf(world));
      const before = await everythingIn(earlier.dir);

      const next = world.translator({ session: SESSION });
      await (await taken(next, RESUMES, ROW)).swept;
      expect(rowsOf(next)).toEqual([ROW]);
      expect(await everythingIn(earlier.dir)).toEqual(before);
      expect(isProcessRunning(earlier.pid)).toBe(true);
      expect(isProcessRunning(shell.pid)).toBe(true);
    });
  },
);

test("this build's hook, run in a folder the earlier build's translator made and still holds, writes what that build's own hook writes and no more: an empty arrival file under a version-4 token and one binding for each name, with no record of no stop and no folder for one", async () => {
  await inScene(PLAIN, async (scene) => {
    const { dir } = scene.witness;
    // The folder as that translator made it: no place for a record of no stop or for rows, and no owner record.
    await Bun.$`rm -rf ${dir}/unsignalled ${dir}/rows ${dir}/owner.json`.quiet();
    const before = await namesUnder(dir);
    await announcedCommand(scene.witness, commandCall("call-main", "sleep 30"));
    const added = (await namesUnder(dir)).filter((name) => !before.includes(name));

    const launches = added.filter((name) => name.startsWith("launches/"));
    expect(launches).toHaveLength(1);
    const token = launches[0]?.slice("launches/".length) ?? "";
    expect(token).toMatch(TOKEN);
    expect(token.charAt(VERSION_AT)).toBe("4");
    const arrival = Bun.file(`${dir}/launches/${token}`);
    expect(await arrival.text()).toBe("");
    expect((await arrival.stat()).mode % PERMISSIONS).toBe(OWNER_ONLY);

    const bindings = added.filter((name) => name.startsWith("names/"));
    expect(bindings).toContain(nameFileOf("call-main"));
    const texts = await Promise.all(bindings.map(async (name) => await Bun.file(`${dir}/${name}`).text()));
    expect(new Set(texts).size).toBe(1);
    expect(texts[0]).toMatch(new RegExp(`^${token} call-main(?: [\\w-]+/task-\\d+)?\\n$`, "u"));
    // Nothing else: that translator comes upon no record it does not know.
    expect(added.toSorted()).toEqual([...launches, ...bindings].toSorted());
  });
});
