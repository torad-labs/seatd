import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { launcherEnv, launcherProblem as problemOf } from "./managed-launcher.adapter.ts";

const RUNNABLE = 0o700;
const PLAIN = { hasGroupedTerminal: false, isRestored: false };
const GROUPED = { hasGroupedTerminal: true, isRestored: false };
const RESTORED = { hasGroupedTerminal: false, isRestored: true };
const folder = mkdtempSync("/tmp/seatd-launcher-");
afterAll(() => {
  rmSync(folder, { recursive: true, force: true });
});

/** Why the launcher at `path` cannot start `session`, in words, if it cannot. */
async function launcherProblem(
  path: string,
  session: Parameters<typeof problemOf>[1],
): Promise<string | undefined> {
  return (await problemOf(path, session))?.reason;
}

function launcher(name: string, script: string): string {
  const path = `${folder}/${name}`;
  writeFileSync(path, `#!/bin/sh\n${script}\n`, { mode: RUNNABLE });
  return path;
}

test("only a launcher that offers managed sessions and ends well is taken for one", async () => {
  expect(await launcherProblem(launcher("good", "echo '[--managed-v2 NEW_DIR]' >&2"), PLAIN)).toBeUndefined();
  expect(await launcherProblem(launcher("old", "echo 'usage: seatd-pipe'"), PLAIN)).toContain("same release");
  expect(await launcherProblem(launcher("broken", "echo --managed-v2; exit 3"), PLAIN)).toContain(
    "ended with 3",
  );
  expect(await launcherProblem(`${folder}/none`, PLAIN)).toContain("no seatd-pipe at");
});

test("a plain launcher's cached capabilities cannot authorize grouped terminals or restoration", async () => {
  const before = launcher("plain", "echo '[--managed-v2 NEW_DIR]'");
  expect(await launcherProblem(before, PLAIN)).toBeUndefined();
  expect(await launcherProblem(before, { ...PLAIN, isScoped: true })).toContain("scoped launch");
  expect(await launcherProblem(before, GROUPED)).toContain("terminal in a group");
  expect(await launcherProblem(before, RESTORED)).toContain("cannot say how a session ended");

  const usage = "[--managed-v2 NEW_DIR] | seatd-pipe --terminal [--root PATH] [--group GROUP] -- COMMAND";
  expect(await launcherProblem(launcher("grouped", `echo '${usage}'`), GROUPED)).toBeUndefined();
  const recording = "[--managed-v2 NEW_DIR [--record-program]]";
  expect(await launcherProblem(launcher("recording", `echo '${recording}'`), RESTORED)).toBeUndefined();
});

test("whatever else is at a launcher's path is stopped once it has said too much", async () => {
  const problem = await launcherProblem(launcher("endless", "exec yes"), PLAIN);
  expect(problem).toContain("ended with SIGKILL");
});

test("a launcher that a stop from outside ended while it was asked is not at fault, and one that fails by itself is", async () => {
  for (const signal of ["TERM", "INT", "HUP"]) {
    const cut = await problemOf(launcher(`cut-${signal}`, `kill -${signal} $$; sleep 5`), PLAIN);
    expect(cut).toEqual({
      reason: expect.stringContaining(
        `was stopped while seatd asked what it takes (--help ended with SIG${signal})`,
      ),
      isCutOff: true,
    });
  }
  // Asked again once nothing stops it, the same launcher is taken.
  const path = launcher(
    "later",
    `test -e ${folder}/asked || { touch ${folder}/asked; kill -TERM $$; sleep 5; }\necho --managed-v2`,
  );
  expect(await problemOf(path, PLAIN)).toMatchObject({ isCutOff: true });
  expect(await problemOf(path, PLAIN)).toBeUndefined();
  for (const script of ["kill -SEGV $$; sleep 5", "kill -KILL $$; sleep 5", "exit 3"]) {
    const broken = await problemOf(launcher("fails", script), PLAIN);
    expect(broken?.reason).toContain("does not run");
    expect(broken).not.toHaveProperty("isCutOff");
  }
});

test("only scoped launches lose the current and former seat credentials", () => {
  const { current, former } = SEATD_VARIABLE.seatToken;
  const retained = { ordinary: "/bin", [`${current}_EXTRA`]: "ordinary" };
  const credentials = Object.fromEntries([current, ...former].map((name) => [name, "secret"]));
  const env = { ...retained, ...credentials };
  expect(launcherEnv(env, true)).toEqual(retained);
  expect(launcherEnv(env, false)).toEqual({ ...retained, ...credentials });
});
