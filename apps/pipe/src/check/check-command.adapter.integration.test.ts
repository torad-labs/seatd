import { afterAll, expect, test } from "bun:test";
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
 * run, records that under the seatd root, and leaves no process behind: the agent's command, and, where the system
 * shows a process's environment (Linux), a background command whose shell exited at once, so that the system gave it
 * to another parent before the run ever saw it under the translator. macOS shows no other process's environment, so
 * there such a command is the gap the docs name; the test ends it itself.
 */

const PIPE = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
/** A sleep no other process on the machine runs, so the table is read for this test's processes alone. */
const PID_DIGITS = 6;
const MARKER_SLEEP = `sleep 313.${String(process.pid).padStart(PID_DIGITS, "0")}`;
const ORPHAN_SLEEP = `sleep 317.${String(process.pid).padStart(PID_DIGITS, "0")}`;
/** What the agent lists as its models, which it answers at once: only the session it is started for gets no answer. */
const LISTED_MODEL: string = String.raw`gemini-3.5-flash-high\tGemini 3.5 Flash (High)`;
const NOT_RUN_EXIT = 3;
const TEST_MS = 90_000;
const SHORT_TIMES = {
  times: { startMs: 5000, scenarioMs: 3000, quietMs: 100, stopMs: 3000 },
};

const folders: string[] = [];

afterAll(() => {
  for (const folder of folders.splice(0)) {
    removeFolderSync(folder);
  }
  for (const row of processesRunning(ORPHAN_SLEEP)) {
    process.kill(row.pid, "SIGKILL");
  }
});

/** Whether this system shows a process's environment, which is how a run finds a command given to another parent. */
const SHOWS_ENVIRONMENT = readTextSync("/proc/self/environ") !== undefined;

function processesRunning(marker: string): readonly { readonly pid: number; readonly args: string }[] {
  const listing = Bun.spawnSync(["ps", "-A", "-ww", "-o", "pid=,ppid=,args="], { stdout: "pipe" });
  return processRowsOf(listing.stdout.toString()).filter((row) => row.args.includes(marker));
}

function processesWithMarker(): readonly string[] {
  const markers = [MARKER_SLEEP];
  if (SHOWS_ENVIRONMENT) {
    markers.push(ORPHAN_SLEEP);
  }
  return markers.flatMap((marker) => processesRunning(marker).map((row) => row.args));
}

function silentAgent(folder: string): string {
  const bin = `${folder}/agent-bin`;
  makeFolderSync(bin);
  writeExecutableSync(
    `${bin}/agy`,
    `#!/bin/sh\nif [ "$1" = --version ]; then echo 1.6.3; exit; fi\nif [ "$1" = models ]; then printf '${LISTED_MODEL}\\n'; exit; fi\necho started >> "${folder}/agent-started"\n${MARKER_SLEEP} &\nsh -c '${ORPHAN_SLEEP} > /dev/null 2>&1 &'\nexec cat > /dev/null\n`,
  );
  return bin;
}

test(
  "simultaneous checks share one failed report and leave no process behind",
  async () => {
    const folder = makePrivateFolderSync(Bun.env.TMPDIR ?? "/tmp", "seatd-check-test-");
    folders.push(folder);
    const root = `${folder}/root`;
    makeFolderSync(root);
    await Bun.write(
      `${root}/harness-profiles.json`,
      JSON.stringify([
        { provider: "claude", pipeHarnessMap: { harnesses: { antigravity: { check: SHORT_TIMES } } } },
      ]),
    );
    const bin = silentAgent(folder);
    const start = (): Bun.Subprocess<"ignore", "pipe", "pipe"> =>
      Bun.spawn([process.execPath, PIPE, "--check", "antigravity", "--root", root], {
        env: Object.fromEntries([
          ["PATH", `${bin}:${Bun.env.PATH ?? ""}`],
          ["HOME", folder],
          ["TMPDIR", folder],
          ["LANG", "C"],
        ]),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
    const check = start();
    const other = start();
    const [output, errors, shared] = await Promise.all([
      new Response(check.stdout).text(),
      new Response(check.stderr).text(),
      new Response(other.stdout).text(),
    ]);
    const code = await check.exited;
    expect(await other.exited).toBe(code);
    expect(shared).toBe(output);

    expect(readTextSync(`${folder}/agent-started`)).toContain("started");
    expect({ code, errors }).toMatchObject({ code: NOT_RUN_EXIT });
    expect(output).toContain("not run: agy opened no conversation within 5 s");
    expect(processesWithMarker()).toEqual([]);
    const records = readTextSync(`${root}/agent-checks/antigravity.jsonl`) ?? "";
    expect(JSON.parse(records.trim())).toMatchObject({
      harness: "antigravity",
      agent: { name: "agy", version: "1.6.3" },
      outcome: "notRun",
      trigger: "command",
    });
  },
  TEST_MS,
);
