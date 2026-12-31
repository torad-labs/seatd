import { describe, expect, test } from "bun:test";
import { createManualClock } from "@seatd/host/manual-clock.memory";
import { seatNamed } from "#kernel/_seat-names.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { createHarness, declarationFor, LIVE_PROCESS, statusFailure, statusValue } from "./_status-world.ts";
import { createStatusActivityMemory } from "./status-activity.memory.ts";

const builder = seatNamed("builder-a");
const other = seatNamed("builder-b");
const EPISODE_STARTED_AT = 1_760_700_000_000;
const SCREEN_HASH = 0x9f_2c;
const CLOCK_START_MS = 5000;
const SCREEN_OPENED_AT_MS = 1000;
const LAST_OUTPUT_AT_MS = 2000;
const INITIAL_SILENCE_MS = 3000;
const CACHE_STEP_MS = 400;
const STEPPED_SILENCE_MS = 3400;
const TEST_PID = 100;

test("status follows the process lifetime, not the stored declaration or episode", async () => {
  const harness = createHarness();
  const unknown = { kind: "unknownSeat", seat: builder } as const;
  expect(statusFailure(await harness.service.status(builder))).toEqual(unknown);
  const stored = declarationFor(builder, {
    model: "claude-opus",
    effort: "high",
    extraArgs: ["--flag"],
    workDir: "/home/m/x",
  });
  harness.declarationsMemory.set(stored);
  expect(statusFailure(await harness.service.status(builder))).toEqual(unknown);
  const episode = { label: "ep-7", startedAt: EPISODE_STARTED_AT };
  harness.episodesMemory.set(builder, episode);
  expect(statusFailure(await harness.service.status(builder))).toEqual(unknown);

  harness.processMemory.set(builder, LIVE_PROCESS);
  harness.screenMemory.setHash(builder, SCREEN_HASH);
  harness.screenMemory.setLastLine(builder, "screen text");
  harness.transcriptMemory.set(builder, "hello");
  expect(statusValue(await harness.service.status(builder))).toMatchObject({
    screen: { hash: SCREEN_HASH, isIncomplete: false },
    screenSource: "screen",
    declaration: stored,
    declarationSource: "declaration",
    episode,
    episodeSource: "episode",
    processSource: "process",
    lastAssistant: { source: "transcript", text: "hello" },
  });
  harness.episodesMemory.set(other, episode);
  expect(statusFailure(await harness.service.status(other))).toEqual({ kind: "unknownSeat", seat: other });
  harness.processMemory.remove(builder);
  expect(statusFailure(await harness.service.status(builder))).toEqual(unknown);
});

describe("status for an existing seat", () => {
  test("a screen that output never reached says so, and stops saying so once it is whole again", async () => {
    const harness = createHarness();
    harness.processMemory.set(builder, { ...LIVE_PROCESS, pid: 100 });
    harness.screenMemory.setHash(builder, SCREEN_HASH);
    harness.screenMemory.setIncomplete(builder, true);
    expect(statusValue(await harness.service.status(builder)).screen).toEqual({
      hash: SCREEN_HASH,
      isIncomplete: true,
    });
    harness.screenMemory.setIncomplete(builder, false);
    expect(statusValue(await harness.service.status(builder)).screen).toEqual({
      hash: SCREEN_HASH,
      isIncomplete: false,
    });
  });

  test("a bare process is known from launch through exit even without other sections", async () => {
    const harness = createHarness();
    harness.processMemory.set(builder, { ...LIVE_PROCESS, pid: 1234 });
    const result = await harness.service.status(builder);
    const status = statusValue(result);
    expect(status.seat).toBe(builder);
    expect(status.process).toEqual({ pid: 1234, hasExited: false, exitCode: undefined, signal: undefined });
    expect(status.processSource).toBe("process");
    expect(status.screen).toBeUndefined();
    expect(status.screenSource).toBe("none");
    expect(status.episode).toBeUndefined();
    expect(status.episodeSource).toBe("none");
    expect(status.declaration).toBeUndefined();
    expect(status.declarationSource).toBe("none");

    harness.processMemory.set(builder, { pid: 1234, hasExited: true, exitCode: 1, signal: "SIGTERM" });
    expect(statusValue(await harness.service.status(builder)).process).toEqual({
      pid: 1234,
      hasExited: true,
      exitCode: 1,
      signal: "SIGTERM",
    });
  });
  test("a damaged declaration leaves the live seat's unlabeled episode and screen readable", async () => {
    const harness = createHarness();
    harness.processMemory.set(builder, LIVE_PROCESS);
    harness.declarationsMemory.damage(builder);
    harness.episodesMemory.set(builder, { label: undefined, startedAt: 999 });
    harness.screenMemory.setLastLine(builder, "working");
    const result = await harness.service.status(builder);
    expect(result.ok && result.value.declaration).toBeUndefined();
    expect(result.ok && result.value.declarationSource).toBe("damaged");
    // The rest of the status reads on as for any other seat.
    expect(result.ok && result.value.lastAssistant).toEqual({ text: "working", source: "screen" });
    expect(result.ok && result.value.episode).toEqual({ label: undefined, startedAt: 999 });
    expect(result.ok && result.value.episodeSource).toBe("episode");
  });
});

describe("status service: the pressure on the run", () => {
  test("the pressure on the seat's run is answered as the seats service read it, and none where it read none", async () => {
    const clock = createManualClock(CLOCK_START_MS);
    const activity = createStatusActivityMemory(clock);
    const screenActivity = new Map<
      SeatName,
      { readonly openedAt: number; readonly lastOutputAt: number | undefined }
    >([[builder, { openedAt: SCREEN_OPENED_AT_MS, lastOutputAt: LAST_OUTPUT_AT_MS }]]);
    const harness = createHarness({ activity, clock });
    harness.screenMemory.activityOf = (
      seat: SeatName,
    ): { readonly openedAt: number; readonly lastOutputAt: number | undefined } | undefined =>
      screenActivity.get(seat);
    harness.processMemory.set(builder, { ...LIVE_PROCESS, pid: TEST_PID });
    const initial = statusValue(await harness.service.status(builder));
    expect(initial.pressure).toBeUndefined();
    expect(initial.lastOutputAt).toBe(LAST_OUTPUT_AT_MS);
    expect(initial.silenceMs).toBe(INITIAL_SILENCE_MS);

    clock.advance(CACHE_STEP_MS);
    const [listed] = await harness.service.listedActivitiesOf([builder]);
    expect(listed).toMatchObject({ lastOutputAt: LAST_OUTPUT_AT_MS, silenceMs: STEPPED_SILENCE_MS });

    const pressure = {
      inputBlocked: "holderBacklogged" as const,
      inputRefused: new Map([["holderBacklogged" as const, 2]]),
      outputGaps: 1,
    };
    harness.processMemory.setPressure(builder, pressure);
    expect(statusValue(await harness.service.status(builder)).pressure).toEqual(pressure);

    harness.processMemory.set(builder, { pid: TEST_PID, hasExited: true, exitCode: 0, signal: undefined });
    const exitedStatus = statusValue(await harness.service.status(builder));
    expect(exitedStatus.lastOutputAt).toBeUndefined();
    expect(exitedStatus.silenceMs).toBeUndefined();
  });
});
