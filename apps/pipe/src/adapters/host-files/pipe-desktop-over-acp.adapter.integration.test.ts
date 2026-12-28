import { expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { inFolder, pipe } from "./_driven-scene.ts";

/*
 * Claude Desktop is never spoken for over ACP to a program that has a bridge of its own here. ACP reports no
 * subprocesses, so over it a subagent could not be stopped, watched, read or announced as ended. A launch that asks
 * for it, in any way a launch names the Desktop translator and the ACP adapter, is run through the bridge and told
 * so. Each run below is the packaged launcher's, started as a caller starts it, and what read the program is taken
 * from the catalog the launcher records.
 */

const PRIVATE = 0o700;

/** Every way a launch names the Desktop translator over ACP. */
const DESKTOP_OVER_ACP: readonly (readonly [adapter: string, translator: string])[] = [
  ["acp", "desktop"],
  ["acp", '{"kind":"desktop"}'],
  ["pipe-agent:acp", "desktop"],
  ['{"kind":"agent-turn","inner":"acp"}', "desktop"],
];

/** The launches that keep ACP: another translator for `agy`, and Claude Desktop spoken for to another program. */
const KEEPS_ACP: readonly (readonly [name: string, program: string, translator: string])[] = [
  ["filter", "agy", "filter"],
  ["other", "other-agent", "desktop"],
];

interface Launched {
  readonly stderr: string;
  /** The adapter that read the program, as the launcher recorded it. */
  readonly adapter: unknown;
  /** What the program was started with, a line for each start; empty when it never was. */
  readonly given: string;
}

/** Launches a stand-in named `program`, which only writes down what it was started with, asked to speak ACP. */
async function launchNamed(
  folder: string,
  program: string,
  [adapter, translator]: readonly [string, string],
): Promise<Launched> {
  mkdirSync(folder, { mode: PRIVATE });
  const path = `${folder}/${program}`;
  writeFileSync(path, '#!/bin/sh\necho "$@" >> "$0.given"\n', { mode: PRIVATE });
  const ran = await pipe(
    ["--stream-v2", `${folder}/run`, "--adapter", adapter, "--translator", translator, "--", path, "acp"],
    "",
  );
  let given = "";
  if (existsSync(`${path}.given`)) {
    given = await Bun.file(`${path}.given`).text();
  }
  const catalog: { readonly adapter?: unknown } = await Bun.file(`${folder}/run/catalog.json`).json();
  return { stderr: ran.stderr, adapter: catalog.adapter, given };
}

test("the Desktop translator never speaks ACP to a program that has a bridge here, and any other launch may", async () => {
  await inFolder(async (root) => {
    for (const [index, spelling] of DESKTOP_OVER_ACP.entries()) {
      const healed = await launchNamed(`${root}/desktop-${index}`, "agy", spelling);
      expect(healed.stderr, spelling.join(" ")).toContain("never ACP");
      expect(healed.adapter, spelling.join(" ")).toBe("agy");
      expect(healed.given, spelling.join(" ")).not.toContain("acp");
    }
    for (const [name, program, translator] of KEEPS_ACP) {
      const asked = await launchNamed(`${root}/${name}`, program, ["acp", translator]);
      expect(asked.stderr, name).not.toContain("never ACP");
      expect(asked.adapter, name).toBe("acp");
      expect(asked.given, name).toContain("acp");
    }
  });
});
