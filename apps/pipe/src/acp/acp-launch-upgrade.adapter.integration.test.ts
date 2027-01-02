import { afterAll, expect, test } from "bun:test";

import { namesUnder } from "./_acp-carried-scene.ts";
import { announcedCommand, commandCall, inScene } from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";

/*
 * An install replaces the program while sessions of the build before it go on running, and the hook starts from the new
 * path. So this build's hook runs in folders an earlier build's session made, and leaves there only what that session
 * reads: an arrival file and the bindings that name it. Real folders and the real hook.
 */

afterAll(endOwned);

const PERMISSIONS = 0o1000;
const OWNER_ONLY = 0o600;
/** A launch's token as the earlier build takes one: hexadecimal, in five groups. */
const TOKEN = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;

function nameFileOf(name: string): string {
  return `names/call.${new Bun.CryptoHasher("sha256").update(name).digest("hex")}`;
}

test("a hook leaves an empty arrival file and one binding for each name of the call, and nothing else", async () => {
  await inScene(async (scene) => {
    const { dir } = scene.witness;
    const before = await namesUnder(dir);
    await announcedCommand(scene.witness, commandCall("call-main", "sleep 30"));
    const added = (await namesUnder(dir)).filter((name) => !before.includes(name));

    const launches = added.filter((name) => name.startsWith("launches/"));
    expect(launches).toHaveLength(1);
    const token = launches[0]?.slice("launches/".length) ?? "";
    expect(token).toMatch(TOKEN);
    const arrival = Bun.file(`${dir}/launches/${token}`);
    expect(await arrival.text()).toBe("");
    expect((await arrival.stat()).mode % PERMISSIONS).toBe(OWNER_ONLY);

    const bindings = added.filter((name) => name.startsWith("names/"));
    expect(bindings).toContain(nameFileOf("call-main"));
    const texts = await Promise.all(bindings.map(async (name) => await Bun.file(`${dir}/${name}`).text()));
    expect(new Set(texts).size).toBe(1);
    expect(texts[0]).toMatch(new RegExp(`^${token} call-main(?: [\\w-]+/task-\\d+)?\\n$`, "u"));
    expect(added.toSorted()).toEqual([...launches, ...bindings].toSorted());
  });
});
