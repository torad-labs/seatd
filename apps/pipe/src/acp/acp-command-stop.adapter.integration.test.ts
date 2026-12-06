import { expect, test } from "bun:test";
import { agyCommandStops } from "./acp-command-stop.adapter.ts";

test.each(["unrecorded", "conv/task-7"])("no witness gives no authority to stop %s", async (taskId) => {
  expect(await agyCommandStops.stopCommand({ taskId, command: ":" })).toEqual({
    outcome: "unidentified",
  });
});
