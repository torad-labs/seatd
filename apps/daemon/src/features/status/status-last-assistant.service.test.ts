import { expect, test } from "bun:test";
import { seatNamed } from "#kernel/_seat-names.ts";
import { createHarness, LIVE_PROCESS, statusValue } from "./_status-world.ts";

const builder = seatNamed("builder-a");
test("trimmed transcript text wins until it disappears, then status follows the screen through clear", async () => {
  const harness = createHarness();
  harness.processMemory.set(builder, LIVE_PROCESS);
  harness.transcriptMemory.set(builder, "  assistant says hello  ");
  harness.screenMemory.setLastLine(builder, "  screen fallback  ");
  expect(statusValue(await harness.service.status(builder)).lastAssistant).toEqual({
    text: "assistant says hello",
    source: "transcript",
  });

  harness.transcriptMemory.set(builder, "   ");
  expect(statusValue(await harness.service.status(builder)).lastAssistant).toEqual({
    text: "screen fallback",
    source: "screen",
  });
  harness.transcriptMemory.remove(builder);
  expect(statusValue(await harness.service.status(builder)).lastAssistant).toEqual({
    text: "screen fallback",
    source: "screen",
  });
  const missing = { text: `No status available for ${builder}.`, source: "none" } as const;
  harness.screenMemory.setLastLine(builder, undefined);
  expect(statusValue(await harness.service.status(builder)).lastAssistant).toEqual(missing);
  harness.screenMemory.setLastLine(builder, "   ");
  harness.transcriptMemory.set(builder, "");
  expect(statusValue(await harness.service.status(builder)).lastAssistant).toEqual(missing);
});
