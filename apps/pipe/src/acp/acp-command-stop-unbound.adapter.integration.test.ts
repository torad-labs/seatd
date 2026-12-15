import { afterAll, expect, test } from "bun:test";
import {
  announceLaunchSync,
  createLaunchWitnessDirSync,
  removeLaunchWitnessDirSync,
} from "../adapters/host-files/launch-witness-files.adapter.ts";
import { endOwned, own } from "./_acp-owned-processes.ts";

const COMMAND = "printf same";
const ROOT_PID = 1_000_000_000;
const OTHER_PID: number = ROOT_PID + 1;
const SECOND_MS = 1000;
const PATH_VARIABLE = "PATH";
const SHELL_ARGS = `/bin/sh -c ${COMMAND}`;
const ROW: Readonly<Record<string, number | string>> = {
  pid: OTHER_PID,
  ppid: ROOT_PID,
  pgid: OTHER_PID,
  etime: "00:00",
  stat: "S",
  args: SHELL_ARGS,
  command: SHELL_ARGS,
};
const adapter = new URL("./acp-command-stop.adapter.ts", import.meta.url);

afterAll(endOwned);

// Both OS edges are inert and private to this interpreter. The rows carry argv, even if Stop asks ps not to show it.
const probe = `
const { place, target, row, rows, rowsSequence, atMs, killThrows, secondClaim } = JSON.parse(await Bun.stdin.text());
let psCall = 0;
const { announceLaunchSync } = await import(${JSON.stringify(new URL("../adapters/host-files/launch-witness-files.adapter.ts", import.meta.url).href)});
const signals = [];
process.kill = (pid, signal) => {
  signals.push([pid, signal]);
  if (killThrows) {
    const error = new Error(killThrows);
    error.code = killThrows;
    throw error;
  }
  return true;
};
Bun.spawn = (argv) => {
  if (argv[0] !== "ps") throw new Error("unexpected process in synthetic Stop test");

  const tables = rowsSequence ?? [rows ?? [row]];
  const table = tables[Math.min(psCall, tables.length - 1)];
  psCall += 1;
  const fields = argv[argv.indexOf("-o") + 1].replaceAll("=", "").split(",");
  if (!table.every((entry) => fields.every((field) => Object.hasOwn(entry, field)))) {
    throw new Error("unknown synthetic ps column");
  }
  const listing = table.map((entry) => fields.map((field) => entry[field]).join(" ")).join("\\n") + "\\n";
  return { stdout: new Blob([listing]).stream(), exited: Promise.resolve(0) };
};
const { witnessLaunchesOf } = await import(${JSON.stringify(adapter.href)});
if (secondClaim) announceLaunchSync(place.witnessDir, secondClaim);
const launches = witnessLaunchesOf({ rootPid: place.rootPid, witnessDir: place.witnessDir });
const result = await launches.stopCommand(target);
console.log(JSON.stringify({ result, signals }));
`;

interface StopProbe {
  readonly taskId: string;
  readonly expected: string;
  readonly signals: readonly (readonly [number, string])[];
  readonly rows?: readonly Readonly<Record<string, number | string>>[] | undefined;
  readonly rowsSequence?: readonly (readonly Readonly<Record<string, number | string>>[])[] | undefined;
  readonly atMs?: number | undefined;
  readonly killThrows?: string | undefined;
  readonly secondClaim?: Parameters<typeof announceLaunchSync>[1] | undefined;
}

/** Runs the probe as its own interpreter with the OS edges inert; the fixture's own witness holds one launch. */
async function runProbe(
  probeInput: StopProbe,
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  const dir = createLaunchWitnessDirSync("/tmp", `seatd-stop-witness-${crypto.randomUUID()}`, {
    hooksJson: "{}",
    shims: [],
  });
  const close = own(() => removeLaunchWitnessDirSync(dir));
  try {
    const other = "other-call";
    const token = announceLaunchSync(dir, {
      conversationId: "conv",
      callId: other,
      names: [other, "conv/task-7"],
      command: COMMAND,
    });
    const atMs = probeInput.atMs ?? Math.floor(Date.now() / SECOND_MS);
    await Bun.write(`${dir}/launches/${token}`, `${OTHER_PID} ${atMs}\n`);
    const input = {
      place: { rootPid: ROOT_PID, witnessDir: dir },
      target: { taskId: probeInput.taskId, command: COMMAND },
      secondClaim: probeInput.secondClaim,
      row: ROW,
      rows: probeInput.rows,
      rowsSequence: probeInput.rowsSequence,
      atMs: probeInput.atMs,
      killThrows: probeInput.killThrows,
    };
    const stopped = Bun.spawnSync([process.execPath, "-e", probe], {
      stdin: new TextEncoder().encode(JSON.stringify(input)),
      stdout: "pipe",
      stderr: "pipe",
      env: { [PATH_VARIABLE]: "/dev/null" },
    });
    return {
      exitCode: stopped.exitCode,
      stdout: stopped.stdout.toString(),
      stderr: stopped.stderr.toString(),
    };
  } finally {
    close();
  }
}

const CHILD_PID_OFFSET = 100;
const CHILD_PID: number = OTHER_PID + CHILD_PID_OFFSET;
const LIVE_CHILD: Readonly<Record<string, number | string>> = {
  pid: CHILD_PID,
  ppid: ROOT_PID,
  pgid: OTHER_PID,
  stat: "S",
  etime: "00:00",
  args: SHELL_ARGS,
  command: SHELL_ARGS,
};
const DEFUNCT_CHILD: Readonly<Record<string, number | string>> = { ...LIVE_CHILD, stat: "Z" };

test.each([
  {
    label: "the named call is bound and live",
    taskId: "other-call",
    expected: "stopped",
    signals: [[-OTHER_PID, "SIGTERM"]],
  },
  {
    label: "the named call was never bound",
    taskId: "unbound-call",
    expected: "unidentified",
    signals: [],
  },
  {
    label: "two invocations claim the native alias",
    taskId: "conv/task-7",
    expected: "ambiguous",
    signals: [],
    secondClaim: {
      conversationId: "conv",
      callId: "later",
      names: ["later", "conv/task-7"],
      command: COMMAND,
    },
  },
  {
    label: "a reaped leader's live children are still its group, and are stopped",
    taskId: "other-call",
    expected: "stopped",
    signals: [[-OTHER_PID, "SIGTERM"]],
    rows: [LIVE_CHILD],
  },
  {
    label: "a reaped leader whose children have all exited is answered as not running",
    taskId: "other-call",
    expected: "none",
    signals: [],
    rows: [DEFUNCT_CHILD],
  },
  {
    label: "a leader whose recorded start is older than the launch record is refused",
    taskId: "other-call",
    expected: "none",
    signals: [],
    atMs: Math.floor(Date.now() / SECOND_MS) - 10,
  },
  {
    label: "an ESRCH answer from the signal is answered as not running",
    taskId: "other-call",
    expected: "none",
    signals: [[-OTHER_PID, "SIGTERM"]],
    killThrows: "ESRCH",
  },
  {
    label: "an EPERM on a group whose members have all exited answers as not running",
    taskId: "other-call",
    expected: "none",
    signals: [[-OTHER_PID, "SIGTERM"]],
    killThrows: "EPERM",
    rowsSequence: [[LIVE_CHILD], [LIVE_CHILD], [DEFUNCT_CHILD]],
  },
])("Stop when $label", async ({ secondClaim, ...options }) => {
  const result = await runProbe({ ...options, secondClaim });
  expect(result.exitCode, result.stderr).toBe(0);
  const parsed: {
    readonly result: { readonly outcome: string };
    readonly signals: readonly (readonly [number, string])[];
  } = JSON.parse(result.stdout);
  expect(parsed.result).toMatchObject({ outcome: options.expected });
  expect(parsed.signals).toEqual(options.signals);
});

test("an EPERM the re-read cannot clear raises instead of claiming the group is gone", async () => {
  const result = await runProbe({
    taskId: "other-call",
    expected: "none",
    signals: [],
    killThrows: "EPERM",
    rows: [LIVE_CHILD],
  });
  expect(result.exitCode).not.toBe(0);
});
