import { expect, test } from "bun:test";
import { hostProcesses } from "../composition/platform.ts";
import { stopsUnder } from "./_acp-launch-stops-scene.ts";
import { unwitnessedCommandStops } from "./acp-command-stop.adapter.ts";

test.each(["unrecorded", "conv/task-7"])("no witness gives no authority to stop %s", async (taskId) => {
  const token = crypto.randomUUID();
  expect(await unwitnessedCommandStops.stopCommand({ taskId, token })).toEqual({ outcome: "unidentified" });
  const unplaced = stopsUnder({ witnessDir: undefined, facts: hostProcesses });
  expect(await unplaced.stopCommand({ taskId, token })).toEqual({ outcome: "unidentified" });
});
