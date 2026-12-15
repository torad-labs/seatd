import { expect, test } from "bun:test";
import { hostProcesses } from "../composition/platform.ts";
import { unwitnessedCommandStops, witnessLaunchesOf } from "./acp-command-stop.adapter.ts";

test.each(["unrecorded", "conv/task-7"])("no witness gives no authority to stop %s", async (taskId) => {
  expect(await unwitnessedCommandStops.stopCommand({ taskId, command: ":" })).toEqual({
    outcome: "unidentified",
  });
  expect(
    await witnessLaunchesOf({ witnessDir: undefined, facts: hostProcesses }).stopCommand({
      taskId,
      command: ":",
    }),
  ).toEqual({ outcome: "unidentified" });
});
