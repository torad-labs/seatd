import { run } from "./_acp-carried-scene.ts";
import { tokenNamed } from "./_acp-launch-stops-scene.ts";
import { announcedCommand, commandCall, type Launched, type Scene } from "./_acp-launch-witness-scene.ts";
import { ownFolder } from "./_acp-owned-processes.ts";
import type { WitnessLaunches } from "./acp-command-stop.adapter.ts";

/*
 * A launch whose shim cannot reach this build's helper, for the tests of what a stop then does: the file at the
 * helper's path is a program of the test's own, and a shim that it does not answer as the helper does records its
 * arrival itself, as the build before this one did: `<pid> <seconds>`.
 */

/** The words that run the helper in a shim, as far as the pid the shim passes it. */
const HELPER_WORDS = /'[^'\n]*'(?: '[^'\n]*')* (?="\$\$" "\$__seatd_d")/u;
/** A record that is one arrival as the build before's shim wrote it. */
const EARLIER_ARRIVAL = /^[1-9]\d* [1-9]\d*\n$/u;

/** Puts the program `script` at the helper's path of every shim of the scene, as a file replaced there would be. */
async function atHelperPath(scene: Scene, script: string): Promise<void> {
  const folder = `/tmp/seatd-earlier-helper-${crypto.randomUUID()}`;
  ownFolder(folder);
  await Bun.write(`${folder}/seatd-pipe`, `#!/bin/sh\n${script}\n`);
  run("chmod", "700", `${folder}/seatd-pipe`);
  const shims = await Array.fromAsync(new Bun.Glob("*").scan({ cwd: scene.witness.binDir }));
  await Promise.all(
    shims.map(async (name) => {
      const path = `${scene.witness.binDir}/${name}`;
      const text = await Bun.file(path).text();
      const replaced = text.replace(HELPER_WORDS, `'${folder}/seatd-pipe' `);
      if (replaced === text) {
        throw new Error(`the shim ${name} names no helper`);
      }
      await Bun.write(path, replaced);
    }),
  );
}

/**
 * One call as `agy` makes it: the hook first, then the launch. What its shim recorded is each case's to read, so
 * no record of this build's is waited for.
 */
async function begun(
  scene: Scene,
  call: { readonly callId: string; readonly command: string },
): Promise<Launched> {
  return scene.launch(await announcedCommand(scene.witness, commandCall(call.callId, call.command)));
}

/** The file the one launch bound to a call has its arrival recorded in. */
function recordIn(scene: Scene, stops: WitnessLaunches, callId: string): string {
  const token = tokenNamed(stops, callId);
  if (token === undefined || token === "ambiguous") {
    throw new Error(`no one launch is bound to ${callId}`);
  }
  return `${scene.witness.dir}/launches/${token}`;
}

export { atHelperPath, begun, EARLIER_ARRIVAL, recordIn };
