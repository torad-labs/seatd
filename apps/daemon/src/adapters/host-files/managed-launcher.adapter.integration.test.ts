import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { launcherEnv, launcherProblem } from "./managed-launcher.adapter.ts";

const RUNNABLE = 0o700;
const PLAIN = { hasGroupedTerminal: false, isRestored: false };
const GROUPED = { hasGroupedTerminal: true, isRestored: false };
const RESTORED = { hasGroupedTerminal: false, isRestored: true };
const folder = mkdtempSync("/tmp/seatd-launcher-");
afterAll(() => {
  rmSync(folder, { recursive: true, force: true });
});

function launcher(name: string, script: string): string {
  const path = `${folder}/${name}`;
  writeFileSync(path, `#!/bin/sh\n${script}\n`, { mode: RUNNABLE });
  return path;
}

test("only a launcher that offers managed sessions and ends well is taken for one", async () => {
  expect(await launcherProblem(launcher("good", "echo '[--managed-v2 NEW_DIR]' >&2"), PLAIN)).toBeUndefined();
  const old = launcher("old", "echo 'usage: seatd-pipe'");
  const broken = launcher("broken", "echo --managed-v2; exit 3");
  expect((await launcherProblem(old, PLAIN))?.reason).toContain("same release");
  expect((await launcherProblem(broken, PLAIN))?.reason).toContain("ended with 3");
  expect((await launcherProblem(`${folder}/none`, PLAIN))?.reason).toContain("no seatd-pipe at");
});

test("a plain launcher's cached capabilities cannot authorize grouped terminals or restoration", async () => {
  const before = launcher("plain", "echo '[--managed-v2 NEW_DIR]'");
  expect(await launcherProblem(before, PLAIN)).toBeUndefined();
  expect((await launcherProblem(before, { ...PLAIN, isScoped: true }))?.reason).toContain("scoped launch");
  expect((await launcherProblem(before, GROUPED))?.reason).toContain("terminal in a group");
  expect((await launcherProblem(before, RESTORED))?.reason).toContain("cannot say how a session ended");

  const usage = "[--managed-v2 NEW_DIR] | seatd-pipe --terminal [--root PATH] [--group GROUP] -- COMMAND";
  expect(await launcherProblem(launcher("grouped", `echo '${usage}'`), GROUPED)).toBeUndefined();
  const recording = "[--managed-v2 NEW_DIR [--record-program]]";
  expect(await launcherProblem(launcher("recording", `echo '${recording}'`), RESTORED)).toBeUndefined();
});

test("whatever else is at a launcher's path is stopped once it has said too much", async () => {
  const problem = await launcherProblem(launcher("endless", "exec yes"), PLAIN);
  expect(problem?.reason).toContain("ended with SIGKILL");
});

test("only scoped launches lose the current and former seat credentials", () => {
  const { current, former } = SEATD_VARIABLE.seatToken;
  const retained = { ordinary: "/bin", [`${current}_EXTRA`]: "ordinary" };
  const credentials = Object.fromEntries([current, ...former].map((name) => [name, "secret"]));
  const env = { ...retained, ...credentials };
  expect(launcherEnv(env, true)).toEqual(retained);
  expect(launcherEnv(env, false)).toEqual({ ...retained, ...credentials });
});
