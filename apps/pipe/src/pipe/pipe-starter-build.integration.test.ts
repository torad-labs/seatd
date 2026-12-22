import { expect, test } from "bun:test";
import { starterBuildEntry } from "@seatd/protocol/build-identity";

/*
 * After an install, a launcher that kept running starts its next translator from the new build, which says so on the
 * stderr it inherited. Whoever read that stderr may be gone by then, and the translator still has to serve.
 */

const ENTRY = Bun.fileURLToPath(new URL("../pipe-entry.ts", import.meta.url));
/** The translator's own build, as a compiled program has it written in: one run from source compares with nothing. */
const OWN_BUILD = { version: "1.0.0", commit: null, dirty: null, id: "translator" };
const DEFINE = `SEATD_BUILD=${JSON.stringify(JSON.stringify(OWN_BUILD))}`;
const LAUNCHER = starterBuildEntry({ ...OWN_BUILD, kind: "built", bun: Bun.version, id: "launcher" });

/** Runs the translator, once its stdin has ended: by then the test has done with its stderr. */
function started(mode: string): Bun.Subprocess<"pipe", "ignore", "pipe"> {
  const script = `
    const { runPipeEntry } = await import(${JSON.stringify(ENTRY)});
    await Bun.stdin.text();
    await runPipeEntry([${JSON.stringify(mode)}, "/bin/sh"]);
  `;
  return Bun.spawn([process.execPath, "--define", DEFINE, "--eval", script], {
    env: { ...Bun.env, ...Object.fromEntries([LAUNCHER]) },
    stdin: "pipe",
    stdout: "ignore",
    stderr: "pipe",
  });
}

for (const mode of ["--acp", "--codex"]) {
  test(`the ${mode} translator of another build says so and serves its input to the end`, async () => {
    const child = started(mode);
    child.stdin.end();

    expect(await new Response(child.stderr).text()).toContain(`seatd-pipe ${mode} is 1.0.0`);
    expect(await child.exited).toBe(0);
  });

  test(`the ${mode} translator of another build serves its input to the end though nobody reads its stderr`, async () => {
    const child = started(mode);
    await child.stderr.cancel();
    child.stdin.end();

    expect(await child.exited).toBe(0);
  });
}
