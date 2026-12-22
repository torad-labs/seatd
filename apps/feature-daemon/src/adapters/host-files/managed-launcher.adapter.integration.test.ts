import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { launcherProblem } from "./managed-launcher.adapter.ts";

const RUNNABLE = 0o700;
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
  expect(await launcherProblem(launcher("good", "echo '[--managed-v2 NEW_DIR]' >&2"))).toBeUndefined();
  expect(await launcherProblem(launcher("old", "echo 'usage: seatd-pipe'"))).toContain("same release");
  expect(await launcherProblem(launcher("broken", "echo --managed-v2; exit 3"))).toContain("ended with 3");
  expect(await launcherProblem(`${folder}/none`)).toContain("no seatd-pipe at");
});

test("whatever else is at a launcher's path is stopped once it has said too much", async () => {
  const problem = await launcherProblem(launcher("endless", "exec yes"));
  expect(problem).toContain("ended with SIGKILL");
});
