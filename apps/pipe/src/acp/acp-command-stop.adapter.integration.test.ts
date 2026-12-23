import { expect, test } from "bun:test";
import { hostProcesses } from "../composition/platform.ts";
import { stopsUnder } from "./_acp-launch-stops-scene.ts";

test.each(["unrecorded", "conv/task-7"])("no witness gives no authority to stop %s", async (taskId) => {
  const unplaced = stopsUnder({ witnessDir: undefined, facts: hostProcesses });
  expect(await unplaced.stopCommand({ taskId, token: crypto.randomUUID() })).toEqual({
    outcome: "unidentified",
  });
});
