import { expect, test } from "@seatd/host/_seated-tests";
import { isRunning, stopHolderProcess } from "./_real-holder.ts";

/*
 * A real holder a test starts ends with that test. A holder outlives the process that started it by design, so a test
 * that throws before it stops its holder would leave it running, a child of nothing, after its `bun test` exits; a
 * failing check run once left nineteen behind on one machine this way.
 */

const LEFT_BY_A_THROW = `${import.meta.dir}/_holder-left-by-a-throw.ts`;
const HOLDER_PID = /^holder pid (?<pid>\d+)$/mu;

test("a holder whose test throws before stopping it is gone once that test's run exits", async () => {
  const run = Bun.spawn([process.execPath, "test", LEFT_BY_A_THROW], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
    run.exited,
  ]);
  const shown = HOLDER_PID.exec(`${stdout}\n${stderr}`)?.groups?.pid;
  if (shown === undefined) {
    throw new Error(`the run printed no holder pid (exit ${code}):\n${stdout}\n${stderr}`);
  }
  const pid = Number(shown);
  try {
    expect({ code, isHolderRunning: await isRunning(pid) }).toEqual({ code: 1, isHolderRunning: false });
  } finally {
    await stopHolderProcess(pid);
  }
});
