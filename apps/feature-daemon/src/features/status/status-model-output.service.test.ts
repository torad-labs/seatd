import { expect, test } from "bun:test";
import { createManualClock } from "#kernel/manual-clock.memory.ts";
import type { TranscriptModelOutput } from "#kernel/model-output.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { LIVE_PROCESS, seatNamed, statusValue } from "./_status-world.ts";
import { createStatusService } from "./status.service.ts";
import { createStatusActivityMemory } from "./status-activity.memory.ts";
import { createStatusDeclarationsMemory } from "./status-declarations.memory.ts";
import { createStatusEpisodesMemory } from "./status-episodes.memory.ts";
import { createStatusProcessMemory } from "./status-process.memory.ts";
import type { StatusReading } from "./status-readings.port.ts";
import { createStatusScreenMemory } from "./status-screen.memory.ts";
import { createStatusTranscriptMemory } from "./status-transcript.memory.ts";

/*
 * What a seat's transcript says of its model's output travels with the activity reading made with it, for the daemon's
 * watchers to hear, and with nothing else: the status a caller is answered is unchanged, and a reading whose
 * transcript said nothing carries nothing.
 */

const builder = seatNamed("builder-a");
const READ_AT = 1000;
const SILENT_SINCE = 900;
const TOOL_AT_WORK: TranscriptModelOutput = { since: SILENT_SINCE, waitingOn: "tool", openTools: 1 };

function world(): {
  readonly readings: StatusReading[];
  readonly activity: ReturnType<typeof createStatusActivityMemory>;
  readonly service: ReturnType<typeof createStatusService>;
} {
  const clock = createManualClock(READ_AT);
  const activity = createStatusActivityMemory(clock);
  const process = createStatusProcessMemory();
  process.set(builder, { ...LIVE_PROCESS, id: "seat_1" });
  const readings: StatusReading[] = [];
  const service = createStatusService({
    process,
    activity,
    clock,
    screen: createStatusScreenMemory(),
    episodes: createStatusEpisodesMemory(),
    declarations: createStatusDeclarationsMemory(),
    transcript: createStatusTranscriptMemory(),
    readings: {
      noted(_seat: SeatName, reading: StatusReading): void {
        readings.push(reading);
      },
    },
  });
  return { readings, activity, service };
}

test("a working seat's reading carries what its transcript said of its model's output, and its status does not", async () => {
  const { readings, activity, service } = world();
  activity.set(builder, "working");
  activity.setModel(builder, TOOL_AT_WORK);
  const status = statusValue(await service.status(builder));
  expect(readings).toEqual([{ state: "working", source: "process", at: READ_AT, model: TOOL_AT_WORK }]);
  expect(JSON.stringify(status)).not.toContain("waitingOn");
});

test("a reading whose transcript said nothing of the model carries nothing", async () => {
  const { readings, activity, service } = world();
  activity.set(builder, "working");
  await service.status(builder);
  expect(readings).toEqual([{ state: "working", source: "process", at: READ_AT }]);
});
