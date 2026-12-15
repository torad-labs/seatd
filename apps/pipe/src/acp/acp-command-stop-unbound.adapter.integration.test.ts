import { afterAll, expect, test } from "bun:test";
import {
  announceLaunchSync,
  createLaunchWitnessDirSync,
  removeLaunchWitnessDirSync,
} from "../adapters/host-files/launch-witness-files.adapter.ts";
import { endOwned, own } from "./_acp-owned-processes.ts";
import { recordedLaunchOf } from "./acp-launch-witness.adapter.ts";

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

// Both OS edges are inert and private to this interpreter. The only row has argv, even if Stop asks ps not to show it.
const probe = `
const { place, target, row, secondClaim } = JSON.parse(await Bun.stdin.text());
const { announceLaunchSync } = await import(${JSON.stringify(new URL("../adapters/host-files/launch-witness-files.adapter.ts", import.meta.url).href)});
const signals = [];
process.kill = (pid, signal) => { signals.push([pid, signal]); return true; };
Bun.spawn = (argv) => {
  if (argv[0] !== "ps") throw new Error("unexpected process in synthetic Stop test");

  const fields = argv[argv.indexOf("-o") + 1].replaceAll("=", "").split(",");
  if (!fields.every(field => Object.hasOwn(row, field))) throw new Error("unknown synthetic ps column");
  const listing = fields.map(field => row[field]).join(" ") + "\\n";
  return { stdout: new Blob([listing]).stream(), exited: Promise.resolve(0) };
};
const { witnessLaunchesOf } = await import(${JSON.stringify(adapter.href)});
if (secondClaim) announceLaunchSync(place.witnessDir, secondClaim);
const launches = witnessLaunchesOf({ rootPid: place.rootPid, witnessDir: place.witnessDir });
const result = await launches.stopCommand(target);
console.log(JSON.stringify({ result, signals }));
`;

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
  },
])("Stop when $label", async ({ taskId, expected, signals }) => {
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
    await Bun.write(`${dir}/launches/${token}`, `${OTHER_PID} ${Math.floor(Date.now() / SECOND_MS)}\n`);
    expect(recordedLaunchOf(dir, other)?.identity).toMatchObject({ kind: "one", pid: OTHER_PID });

    let secondClaim: Parameters<typeof announceLaunchSync>[1] | undefined;
    if (taskId === "conv/task-7") {
      secondClaim = { conversationId: "conv", callId: "later", names: ["later", taskId], command: COMMAND };
    }
    const input = {
      place: { rootPid: ROOT_PID, witnessDir: dir },
      target: { taskId, command: COMMAND },
      secondClaim,
      row: ROW,
    };
    const stopped = Bun.spawnSync([process.execPath, "-e", probe], {
      stdin: new TextEncoder().encode(JSON.stringify(input)),
      stdout: "pipe",
      stderr: "pipe",
      env: { [PATH_VARIABLE]: "/dev/null" },
    });
    expect(stopped.exitCode, stopped.stderr.toString()).toBe(0);
    const parsed = JSON.parse(stopped.stdout.toString());
    expect(parsed.result).toMatchObject({ outcome: expected });
    expect(parsed.signals).toEqual(signals);
  } finally {
    close();
  }
});
