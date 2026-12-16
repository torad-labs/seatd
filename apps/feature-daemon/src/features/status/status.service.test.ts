import { describe, expect, test } from "bun:test";
import {
  createHarness,
  declarationFor,
  LIVE_PROCESS,
  seatNamed,
  statusFailure,
  statusValue,
} from "./_status-world.ts";

const builder = seatNamed("builder-a");
const other = seatNamed("builder-b");
const EPISODE_STARTED_AT = 1_760_700_000_000;
const SCREEN_HASH = 0x9f_2c;
const SECTIONS_SCREEN_HASH = 123;

describe("status service: which seats are known", () => {
  test("unknown seat with no process, no declaration, no episode fails as unknownSeat", async () => {
    const harness = createHarness();
    const result = await harness.service.status(builder);
    expect(result.ok).toBe(false);
    expect(statusFailure(result)).toEqual({ kind: "unknownSeat", seat: builder });
  });

  test("a seat with only a declaration and no process is an unknown seat", async () => {
    const harness = createHarness();
    harness.declarationsMemory.set(declarationFor(builder));
    const result = await harness.service.status(builder);
    expect(result.ok).toBe(false);
    expect(statusFailure(result)).toEqual({ kind: "unknownSeat", seat: builder });
  });

  test("a seat with only an episode and no process is an unknown seat", async () => {
    const harness = createHarness();
    harness.episodesMemory.set(builder, { label: "ep-7", startedAt: EPISODE_STARTED_AT });
    const result = await harness.service.status(builder);
    expect(result.ok).toBe(false);
    expect(statusFailure(result)).toEqual({ kind: "unknownSeat", seat: builder });
  });

  test("a seat is known only while it has a process, whatever else is recorded", async () => {
    const harness = createHarness();
    expect((await harness.service.status(builder)).ok).toBe(false);
    harness.declarationsMemory.set(declarationFor(builder));
    harness.episodesMemory.set(builder, { label: "ep-1", startedAt: 1 });
    expect((await harness.service.status(builder)).ok).toBe(false);
    harness.processMemory.set(builder, LIVE_PROCESS);
    expect((await harness.service.status(builder)).ok).toBe(true);
    harness.processMemory.remove(builder);
    expect((await harness.service.status(builder)).ok).toBe(false);
  });

  test("status for a different seat does not see another seat's records", async () => {
    const harness = createHarness();
    harness.processMemory.set(builder, LIVE_PROCESS);
    const result = await harness.service.status(other);
    expect(result.ok).toBe(false);
  });
});

describe("status service: the process and the screen", () => {
  test("a seat with a process reports its episode and declaration as decorations", async () => {
    const harness = createHarness();
    harness.processMemory.set(builder, LIVE_PROCESS);
    harness.episodesMemory.set(builder, { label: "ep-7", startedAt: EPISODE_STARTED_AT });
    harness.declarationsMemory.set(declarationFor(builder));
    const result = await harness.service.status(builder);
    expect(result.ok).toBe(true);
    const status = statusValue(result);
    expect(status.episode).toEqual({ label: "ep-7", startedAt: EPISODE_STARTED_AT });
    expect(status.episodeSource).toBe("episode");
    expect(status.declaration).toEqual(declarationFor(builder));
    expect(status.declarationSource).toBe("declaration");
    expect(status.processSource).toBe("process");
  });

  test("screen hash present reports screen source screen", async () => {
    const harness = createHarness();
    harness.processMemory.set(builder, { ...LIVE_PROCESS, pid: 100 });
    harness.screenMemory.setHash(builder, SCREEN_HASH);
    const result = await harness.service.status(builder);
    expect(result.ok).toBe(true);
    const status = statusValue(result);
    expect(status.screen).toEqual({ hash: SCREEN_HASH, isIncomplete: false });
    expect(status.screenSource).toBe("screen");
  });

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

  test("screen absent reports screen none", async () => {
    const harness = createHarness();
    harness.processMemory.set(builder, { ...LIVE_PROCESS, pid: 100 });
    const result = await harness.service.status(builder);
    expect(result.ok).toBe(true);
    const status = statusValue(result);
    expect(status.screen).toBeUndefined();
    expect(status.screenSource).toBe("none");
  });
});

describe("status service: a seat with a live process", () => {
  test("a seat with a live process is known even when other sections are absent", async () => {
    const harness = createHarness();
    harness.processMemory.set(builder, { ...LIVE_PROCESS, pid: 1234 });
    const result = await harness.service.status(builder);
    expect(result.ok).toBe(true);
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
  });

  test("process reports exit details when seat has exited", async () => {
    const harness = createHarness();
    harness.processMemory.set(builder, { pid: 42, hasExited: true, exitCode: 1, signal: "SIGTERM" });
    const result = await harness.service.status(builder);
    expect(result.ok && result.value.process).toEqual({
      pid: 42,
      hasExited: true,
      exitCode: 1,
      signal: "SIGTERM",
    });
  });
});

describe("status service: the episode and the declaration", () => {
  test("episode absent reports source none", async () => {
    const harness = createHarness();
    harness.processMemory.set(builder, LIVE_PROCESS);
    const result = await harness.service.status(builder);
    expect(result.ok && result.value.episodeSource).toBe("none");
  });

  test("declaration absent reports source none", async () => {
    const harness = createHarness();
    harness.processMemory.set(builder, LIVE_PROCESS);
    const result = await harness.service.status(builder);
    expect(result.ok && result.value.declarationSource).toBe("none");
  });

  test("declaration present reports stored fields with source declaration", async () => {
    const harness = createHarness();
    harness.processMemory.set(builder, LIVE_PROCESS);
    const stored = declarationFor(builder, {
      model: "claude-opus",
      effort: "high",
      extraArgs: ["--flag"],
      workDir: "/home/m/x",
    });
    harness.declarationsMemory.set(stored);
    const result = await harness.service.status(builder);
    expect(result.ok && result.value.declaration).toEqual(stored);
    expect(result.ok && result.value.declarationSource).toBe("declaration");
  });

  test("a damaged declaration shows no fields and says damaged, never none", async () => {
    const harness = createHarness();
    harness.processMemory.set(builder, LIVE_PROCESS);
    harness.declarationsMemory.damage(builder);
    harness.screenMemory.setLastLine(builder, "working");
    const result = await harness.service.status(builder);
    expect(result.ok && result.value.declaration).toBeUndefined();
    expect(result.ok && result.value.declarationSource).toBe("damaged");
    // The rest of the status reads on as for any other seat.
    expect(result.ok && result.value.lastAssistant).toEqual({ text: "working", source: "screen" });
  });

  test("operational seat with undefined label episode reports episode with undefined label", async () => {
    const harness = createHarness();
    harness.processMemory.set(builder, LIVE_PROCESS);
    harness.episodesMemory.set(builder, { label: undefined, startedAt: 999 });
    const result = await harness.service.status(builder);
    expect(result.ok && result.value.episode).toEqual({ label: undefined, startedAt: 999 });
    expect(result.ok && result.value.episodeSource).toBe("episode");
  });
});

describe("status service: every section names its source", () => {
  test("every section names its source even when present", async () => {
    const harness = createHarness();
    harness.processMemory.set(builder, { ...LIVE_PROCESS, pid: 555 });
    harness.screenMemory.setHash(builder, SECTIONS_SCREEN_HASH);
    harness.screenMemory.setLastLine(builder, "line");
    harness.episodesMemory.set(builder, { label: "ep-1", startedAt: 10 });
    harness.declarationsMemory.set(declarationFor(builder));
    harness.transcriptMemory.set(builder, "hello");
    const result = await harness.service.status(builder);
    expect(result.ok).toBe(true);
    const status = statusValue(result);
    expect(status.processSource).toBe("process");
    expect(status.screenSource).toBe("screen");
    expect(status.episodeSource).toBe("episode");
    expect(status.declarationSource).toBe("declaration");
    expect(status.lastAssistant.source).toBe("transcript");
  });

  test("absent sections report source none", async () => {
    const harness = createHarness();
    harness.processMemory.set(other, LIVE_PROCESS);
    const result = await harness.service.status(other);
    expect(result.ok && result.value.episodeSource).toBe("none");
    expect(result.ok && result.value.declarationSource).toBe("none");
    expect(result.ok && result.value.screenSource).toBe("none");
  });
});

describe("status service: the pressure on the run", () => {
  test("the pressure on the seat's run is answered as the seats service read it, and none where it read none", async () => {
    const harness = createHarness();
    harness.processMemory.set(builder, { ...LIVE_PROCESS, pid: 100 });
    expect(statusValue(await harness.service.status(builder)).pressure).toBeUndefined();
    const pressure = {
      inputBlocked: "holderBacklogged" as const,
      inputRefused: new Map([["holderBacklogged" as const, 2]]),
      outputGaps: 1,
    };
    harness.processMemory.setPressure(builder, pressure);
    expect(statusValue(await harness.service.status(builder)).pressure).toEqual(pressure);
  });
});
