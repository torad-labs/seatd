import { describe, expect, test } from "bun:test";
import { createManualClock } from "#kernel/manual-clock.memory.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { createHarness, LIVE_PROCESS, seatNamed, statusValue } from "./_status-world.ts";
import { createStatusService } from "./status.service.ts";
import { createStatusActivityMemory } from "./status-activity.memory.ts";
import { createStatusDeclarationsMemory } from "./status-declarations.memory.ts";
import { createStatusEpisodesMemory } from "./status-episodes.memory.ts";
import { createStatusProcessMemory } from "./status-process.memory.ts";
import type { StatusReading } from "./status-readings.port.ts";
import { createStatusScreenMemory } from "./status-screen.memory.ts";
import { createStatusTranscriptMemory } from "./status-transcript.memory.ts";

/*
 * A status answers one execution of the seat: the process, episode and screen it shows are the seat as it stands
 * when the answer is made, and the evidence beside them (activity, transcript) counts only when it was read wholly
 * within that execution. Evidence of another execution is unavailable, never carried over.
 */

const builder = seatNamed("builder-a");
const FIRST_PID = 101;
const SECOND_PID = 202;
const FIRST_STARTED_AT = 1000;
const SECOND_STARTED_AT = 2000;
const ACTIVITY_READ_MS = 500;

function noReply(): { text: string; source: "none" } {
  return { text: `No status available for ${builder}.`, source: "none" };
}

describe("status service: one execution per answer", () => {
  test("a process replaced while the status is read answers the new one, with none of the old one's transcript", async () => {
    const harness = createHarness();
    harness.processMemory.set(builder, { ...LIVE_PROCESS, pid: FIRST_PID });
    harness.episodesMemory.set(builder, { label: "A", startedAt: FIRST_STARTED_AT });
    harness.transcriptMemory.set(builder, "reply A");
    const pending = harness.service.status(builder);
    harness.processMemory.set(builder, { ...LIVE_PROCESS, pid: SECOND_PID });
    harness.episodesMemory.set(builder, { label: "B", startedAt: SECOND_STARTED_AT });
    harness.transcriptMemory.set(builder, "reply B");
    const status = statusValue(await pending);
    expect(status.process.pid).toBe(SECOND_PID);
    expect(status.episode).toEqual({ label: "B", startedAt: SECOND_STARTED_AT });
    expect(status.lastAssistant).toEqual(noReply());
  });

  test("a new execution under a reused pid is told apart by the seat's id", async () => {
    const harness = createHarness();
    harness.processMemory.set(builder, { ...LIVE_PROCESS, pid: FIRST_PID, id: "seat_a" });
    harness.transcriptMemory.set(builder, "reply A");
    const pending = harness.service.status(builder);
    harness.processMemory.set(builder, { ...LIVE_PROCESS, pid: FIRST_PID, id: "seat_b" });
    harness.transcriptMemory.set(builder, "reply B");
    const status = statusValue(await pending);
    expect(status.lastAssistant).toEqual(noReply());
  });

  test("an execution that is not replaced keeps its transcript, and the seat's id is not part of the answer", async () => {
    const harness = createHarness();
    harness.processMemory.set(builder, { ...LIVE_PROCESS, pid: FIRST_PID, id: "seat_a" });
    harness.transcriptMemory.set(builder, "reply A");
    const status = statusValue(await harness.service.status(builder));
    expect(status.lastAssistant).toEqual({ text: "reply A", source: "transcript" });
    expect(status.process).toEqual({
      pid: FIRST_PID,
      hasExited: false,
      exitCode: undefined,
      signal: undefined,
    });
  });
});

describe("status service: an execution that ends while read", () => {
  test("an execution that exits while read keeps its transcript and reports the exit", async () => {
    const harness = createHarness();
    harness.processMemory.set(builder, { ...LIVE_PROCESS, pid: FIRST_PID, id: "seat_a" });
    harness.transcriptMemory.set(builder, "reply A");
    const pending = harness.service.status(builder);
    harness.processMemory.set(builder, {
      pid: FIRST_PID,
      id: "seat_a",
      hasExited: true,
      exitCode: 0,
      signal: undefined,
    });
    const status = statusValue(await pending);
    expect(status.process).toEqual({ pid: FIRST_PID, hasExited: true, exitCode: 0, signal: undefined });
    expect(status.lastAssistant).toEqual({ text: "reply A", source: "transcript" });
  });

  test("a seat that disappears while read is an unknown seat, with nothing of what it had", async () => {
    const harness = createHarness();
    harness.processMemory.set(builder, { ...LIVE_PROCESS, pid: FIRST_PID });
    harness.transcriptMemory.set(builder, "reply A");
    const pending = harness.service.status(builder);
    harness.processMemory.remove(builder);
    const result = await pending;
    expect(result.ok).toBe(false);
  });
});

describe("status service: activity read across executions", () => {
  test("activity read while the process was replaced is unavailable for both, and is never recorded", async () => {
    const clock = createManualClock();
    const process = createStatusProcessMemory();
    const activity = createStatusActivityMemory(clock);
    const noted: string[] = [];
    const service = createStatusService({
      process,
      screen: createStatusScreenMemory(),
      episodes: createStatusEpisodesMemory(),
      declarations: createStatusDeclarationsMemory(),
      transcript: createStatusTranscriptMemory(),
      activity,
      readings: {
        noted: (_seat: SeatName, reading: { readonly state: string }): void => {
          noted.push(reading.state);
        },
      },
      clock,
    });
    process.set(builder, { ...LIVE_PROCESS, pid: FIRST_PID });
    activity.set(builder, "working");
    activity.readsTake(builder, ACTIVITY_READ_MS);
    const pending = service.status(builder);
    process.set(builder, { ...LIVE_PROCESS, pid: SECOND_PID });
    clock.advance(ACTIVITY_READ_MS);
    const status = statusValue(await pending);
    expect(status.process.pid).toBe(SECOND_PID);
    expect(status.activity).toBeUndefined();
    expect(noted).toEqual([]);
  });
});

test("readings keep the assessment and sample time, never a reused PID's stale evidence or transcript", async () => {
  const clock = createManualClock(FIRST_STARTED_AT);
  const activity = createStatusActivityMemory(clock);
  const process = createStatusProcessMemory();
  const transcript = createStatusTranscriptMemory();
  const readings: StatusReading[] = [];
  const service = createStatusService({
    process,
    activity,
    clock,
    screen: createStatusScreenMemory(),
    episodes: createStatusEpisodesMemory(),
    declarations: createStatusDeclarationsMemory(),
    transcript,
    readings: {
      noted(_seat: SeatName, reading: StatusReading): void {
        readings.push(reading);
      },
    },
  });
  transcript.set(builder, "private words");
  process.set(builder, { ...LIVE_PROCESS, id: "seat_1" });
  activity.set(builder, "working");
  activity.readsTake(builder, ACTIVITY_READ_MS);
  const old = service.status(builder);
  process.set(builder, { ...LIVE_PROCESS, id: "seat_2" });
  activity.set(builder, "unobserved");
  const sampleAt = clock.now();
  const fresh = service.status(builder);
  clock.advance(ACTIVITY_READ_MS);
  expect(statusValue(await old).activity).toBeUndefined();
  const status = statusValue(await fresh);
  expect(status.lastAssistant.text).toBe("private words");
  expect(status.activity?.state).toBe("unknown");
  expect(readings).toMatchObject([
    { state: "unknown", source: "process", at: sampleAt, uncertainty: status.activity?.evidence.reason },
  ]);
  activity.set(builder, "idle");
  activity.readsTake(builder, 0);
  await service.status(builder);
  expect(readings.at(-1)).toEqual({ state: "idle", source: "process", at: clock.now() });
});

test("a roster never reuses a cached busy assessment for another episode with the same pid", async () => {
  const clock = createManualClock();
  const activity = createStatusActivityMemory(clock);
  const process = createStatusProcessMemory();
  const service = createStatusService({
    process,
    activity,
    clock,
    screen: createStatusScreenMemory(),
    episodes: createStatusEpisodesMemory(),
    declarations: createStatusDeclarationsMemory(),
    transcript: createStatusTranscriptMemory(),
  });
  process.set(builder, { ...LIVE_PROCESS, id: "seat_1" });
  activity.set(builder, "working");
  expect(await service.activityStateOf(builder)).toBe("working");
  process.set(builder, { ...LIVE_PROCESS, id: "seat_2" });
  activity.set(builder, "idle");
  expect(await service.listedActivitiesOf([builder])).toEqual([{ reported: "idle", assessed: "idle" }]);
  expect(await service.activityStatesOf([builder])).toEqual(["idle"]);
});

test("a late roster must not substitute a successor's activity into the prior process row", async () => {
  const clock = createManualClock();
  const activity = createStatusActivityMemory(clock);
  const process = createStatusProcessMemory();
  const service = createStatusService({
    process,
    activity,
    clock,
    screen: createStatusScreenMemory(),
    episodes: createStatusEpisodesMemory(),
    declarations: createStatusDeclarationsMemory(),
    transcript: createStatusTranscriptMemory(),
  });
  const slow = seatNamed("slow");
  process.set(slow, LIVE_PROCESS);
  activity.readsTake(slow, ACTIVITY_READ_MS);
  process.set(builder, { ...LIVE_PROCESS, id: "seat_1" });
  activity.set(builder, "working");
  await service.activityStateOf(builder);
  const pending = service.listedActivitiesOf([builder, slow]);
  process.set(builder, { ...LIVE_PROCESS, id: "seat_2" });
  activity.set(builder, "idle");
  await service.activityStateOf(builder);
  clock.advance(ACTIVITY_READ_MS);
  const [row] = await pending;
  expect(row).toEqual({ reported: "unknown", assessed: undefined });
});
