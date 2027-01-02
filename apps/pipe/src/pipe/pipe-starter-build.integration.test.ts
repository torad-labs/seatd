import { afterAll, expect, test } from "bun:test";
import { starterBuildEntry } from "@seatd/protocol/build-identity";
import { endOwned, ownChild, ownFolder } from "../acp/_acp-owned-processes.ts";
import { AGY_PROFILE } from "../adapters/agy-state/agy-paths.policy.ts";
import { fixture } from "../adapters/host-files/_native-fixture.ts";

/*
 * After an install, a launcher that kept running starts its next translator from the new build, which says so on the
 * stderr it inherited. Whoever read that stderr may be gone by then, and the translator still has to start.
 */

afterAll(endOwned);

const ENTRY = Bun.fileURLToPath(new URL("../pipe-entry.ts", import.meta.url));
/** The translator's own build, as a compiled program has it written in: one run from source compares with nothing. */
const OWN_BUILD = { version: "1.0.0", commit: null, dirty: null, id: "translator" };
const DEFINE = `SEATD_BUILD=${JSON.stringify(JSON.stringify(OWN_BUILD))}`;
const LAUNCHER = starterBuildEntry({ ...OWN_BUILD, kind: "built", bun: Bun.version, id: "launcher" });

/**
 * Starts the translator once its stdin has ended, by when the test has done with its stderr, so a translator that
 * starts ends at once with 0. Its home is the test's own, with what a translator looks for before it reads anything:
 * AGY's profile, and the screen library's place. Its agent is a shell, and is never started.
 */
function started(mode: string, agent: string): Bun.Subprocess<"pipe", "ignore", "pipe"> {
  const home = `/tmp/seatd-starter-build-${crypto.randomUUID()}`;
  ownFolder(home);
  fixture.mkdirSync(`${home}/${AGY_PROFILE}`, { recursive: true });
  fixture.mkdirSync(`${home}/.local/lib/seatd`, { recursive: true });
  fixture.writeFileSync(`${home}/.local/lib/seatd/libseatd_screen.so`, "");
  const script = `
    const { runPipeEntry } = await import(${JSON.stringify(ENTRY)});
    await Bun.stdin.text();
    await runPipeEntry(${JSON.stringify([mode, agent])});
  `;
  const child = Bun.spawn([process.execPath, "--no-env-file", "--define", DEFINE, "--eval", script], {
    cwd: home,
    env: Object.fromEntries([["HOME", home], ["PATH", "/usr/bin:/bin"], LAUNCHER]),
    stdin: "pipe",
    stdout: "ignore",
    stderr: "pipe",
  });
  ownChild(child);
  return child;
}

for (const { mode, agent } of [
  { mode: "--agy", agent: "--agy-bin=/bin/sh" },
  { mode: "--codex", agent: "--codex-bin=/bin/sh" },
]) {
  test(`the ${mode} translator of another build says so and starts`, async () => {
    const child = started(mode, agent);
    child.stdin.end();

    expect(await new Response(child.stderr).text()).toContain(`seatd-pipe ${mode} is 1.0.0`);
    expect(await child.exited).toBe(0);
  });

  test(`the ${mode} translator of another build starts though nobody reads its stderr`, async () => {
    const child = started(mode, agent);
    await child.stderr.cancel();
    child.stdin.end();

    expect(await child.exited).toBe(0);
  });
}
