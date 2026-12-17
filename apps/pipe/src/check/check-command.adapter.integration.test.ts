import { afterEach, expect, test } from "bun:test";
import {
  makeFolderSync,
  makePrivateFolderSync,
  readTextSync,
  removeFolderSync,
  writeExecutableSync,
} from "../adapters/host-files/check-files.adapter.ts";
import { processRowsOf } from "./check-processes.policy.ts";

/*
 * `seatd-pipe --check`, started from source as a person starts it, against an agent that never answers and leaves a
 * command running. The scripted agent is the edge; the translator, the recorder and the check are this build's own.
 * This protects what a person relies on when a check goes wrong: it exits non-zero, says the agent could not be
 * run, records that under the seatd root, and leaves no process behind, the agent's command included.
 */

const PIPE = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
/** A sleep no other process on the machine runs, so the table is read for this test's processes alone. */
const PID_DIGITS = 6;
const MARKER_SLEEP = `sleep 313.${String(process.pid).padStart(PID_DIGITS, "0")}`;
const NOT_RUN_EXIT = 3;
const TEST_MS = 90_000;
const SHORT_TIMES = {
  times: { startMs: 5000, scenarioMs: 3000, quietMs: 100 },
};

const folders: string[] = [];

afterEach(() => {
  for (const folder of folders.splice(0)) {
    removeFolderSync(folder);
  }
});

function processesWithMarker(): readonly string[] {
  const listing = Bun.spawnSync(["ps", "-A", "-ww", "-o", "pid=,ppid=,args="], { stdout: "pipe" });
  return processRowsOf(listing.stdout.toString())
    .map((row) => row.args)
    .filter((args) => args.includes(MARKER_SLEEP));
}

function silentAgent(folder: string): string {
  const bin = `${folder}/agent-bin`;
  makeFolderSync(bin);
  writeExecutableSync(
    `${bin}/agy`,
    `#!/bin/sh\necho started >> "${folder}/agent-started"\n${MARKER_SLEEP} &\nexec cat > /dev/null\n`,
  );
  return bin;
}

test(
  "a check whose agent never answers exits non-zero, records it, and leaves no process behind",
  async () => {
    const folder = makePrivateFolderSync(Bun.env.TMPDIR ?? "/tmp", "seatd-check-test-");
    folders.push(folder);
    const root = `${folder}/root`;
    makeFolderSync(root);
    await Bun.write(
      `${root}/harness-profiles.json`,
      JSON.stringify([{ pipeHarnessMap: { harnesses: { antigravity: { check: SHORT_TIMES } } } }]),
    );
    const bin = silentAgent(folder);
    const check = Bun.spawn([process.execPath, PIPE, "--check", "antigravity", "--root", root], {
      env: Object.fromEntries([
        ["PATH", `${bin}:${Bun.env.PATH ?? ""}`],
        ["HOME", folder],
        ["TMPDIR", folder],
        ["LANG", "C"],
      ]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [output, errors] = await Promise.all([
      new Response(check.stdout).text(),
      new Response(check.stderr).text(),
    ]);
    const code = await check.exited;

    expect(readTextSync(`${folder}/agent-started`)).toContain("started");
    expect({ code, errors }).toMatchObject({ code: NOT_RUN_EXIT });
    expect(output).toContain("not run: agy opened no conversation within 5 s");
    expect(processesWithMarker()).toEqual([]);
    const records = readTextSync(`${root}/agent-checks/antigravity.jsonl`) ?? "";
    expect(JSON.parse(records.trim())).toMatchObject({
      harness: "antigravity",
      outcome: "notRun",
      trigger: "command",
    });
  },
  TEST_MS,
);
