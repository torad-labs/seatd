import { expect, test } from "bun:test";
import {
  fileIdentitySync,
  makeFolderSync,
  makePrivateFolderSync,
  removeFolderSync,
  writeOwnTextSync,
} from "../adapters/host-files/check-files.adapter.ts";
import type { ProcessRow } from "./check-processes.policy.ts";
import { sweepGoneRuns } from "./check-sweep.adapter.ts";

/*
 * Removing the folders of check runs that are gone, with real processes as the runs'. This protects that a folder a
 * run left with its note is removed once its run's process and every process it knew have ended, and that nothing
 * else is: a folder whose run still runs, one with a process of the run still running (known by pid and command line),
 * one without a note, and one that is not a check run's by name.
 */

const NOTE = "seatd-check-left.json";
const HOLD_SECONDS = "30";

/** A process that has ended, and the row it had. */
async function endedRow(): Promise<ProcessRow> {
  const ended = Bun.spawn(["true"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  await ended.exited;
  return { pid: ended.pid, ppid: process.pid, args: "true" };
}

/** A folder named as a run's under `parent`, holding `note` when one is given. */
function runFolder(parent: string, name: string, note: object | undefined): string {
  const folder = `${parent}/${name}`;
  makeFolderSync(folder);
  if (note !== undefined) {
    writeOwnTextSync(`${folder}/${NOTE}`, JSON.stringify(note));
  }
  return folder;
}

test("only the folders of runs proven gone are removed", async () => {
  const parent = makePrivateFolderSync(Bun.env.TMPDIR ?? "/tmp", "seatd-check-sweep-test-");
  const holder = Bun.spawn(["sleep", HOLD_SECONDS], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  try {
    const dead = await endedRow();
    const mark = `SEATD_AGENT_CHECK_RUN=${crypto.randomUUID()}`;
    const living: ProcessRow = { pid: holder.pid, ppid: process.pid, args: `sleep ${HOLD_SECONDS}` };
    const gone = runFolder(parent, "seatd-check-gone", { pid: dead.pid, mark, rows: [dead] });
    const kept = [
      runFolder(parent, "seatd-check-running", { pid: process.pid, mark, rows: [] }),
      runFolder(parent, "seatd-check-holding", { pid: dead.pid, mark, rows: [dead, living] }),
      runFolder(parent, "seatd-check-unnoted", undefined),
      runFolder(parent, "other-gone", { pid: dead.pid, mark, rows: [] }),
    ];

    expect(await sweepGoneRuns(parent)).toEqual([gone]);
    expect(fileIdentitySync(gone)).toBeUndefined();
    expect(kept.filter((folder) => fileIdentitySync(folder) === undefined)).toEqual([]);
  } finally {
    holder.kill("SIGKILL");
    await holder.exited;
    removeFolderSync(parent);
  }
});
