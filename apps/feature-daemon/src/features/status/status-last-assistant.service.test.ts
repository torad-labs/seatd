import { describe, expect, test } from "bun:test";
import { createHarness, declarationFor, LIVE_PROCESS, seatNamed, statusValue } from "./_status-world.ts";

const builder = seatNamed("builder-a");
const CLAIMED_SCREEN_HASH = 42;
const DONE_CLAIM = /"done"/u;

describe("status service: the last assistant text from the transcript", () => {
  test("lastAssistant from transcript when present", async () => {
    const harness = createHarness();
    harness.processMemory.set(builder, LIVE_PROCESS);
    harness.transcriptMemory.set(builder, "assistant says hello");
    harness.screenMemory.setLastLine(builder, "screen fallback");
    const result = await harness.service.status(builder);
    expect(result.ok && result.value.lastAssistant).toEqual({
      text: "assistant says hello",
      source: "transcript",
    });
  });

  test("lastAssistant trims transcript whitespace", async () => {
    const harness = createHarness();
    harness.processMemory.set(builder, LIVE_PROCESS);
    harness.transcriptMemory.set(builder, "  trimmed  ");
    const result = await harness.service.status(builder);
    expect(result.ok && result.value.lastAssistant).toEqual({ text: "trimmed", source: "transcript" });
  });
});

describe("status service: the last assistant text from the screen", () => {
  test("lastAssistant falls back to screen lastLine when transcript is blank", async () => {
    const harness = createHarness();
    harness.processMemory.set(builder, LIVE_PROCESS);
    harness.transcriptMemory.set(builder, "   ");
    harness.screenMemory.setLastLine(builder, "  screen line  ");
    const result = await harness.service.status(builder);
    expect(result.ok && result.value.lastAssistant).toEqual({ text: "screen line", source: "screen" });
  });

  test("lastAssistant falls back to screen when transcript is absent", async () => {
    const harness = createHarness();
    harness.processMemory.set(builder, LIVE_PROCESS);
    harness.screenMemory.setLastLine(builder, "from screen");
    const result = await harness.service.status(builder);
    expect(result.ok && result.value.lastAssistant).toEqual({ text: "from screen", source: "screen" });
  });
});

describe("status service: no last assistant text", () => {
  test("lastAssistant falls back to not blank screen line with trimming", async () => {
    const harness = createHarness();
    harness.processMemory.set(builder, LIVE_PROCESS);
    harness.screenMemory.setLastLine(builder, "   ");
    const result = await harness.service.status(builder);
    expect(result.ok && result.value.lastAssistant).toEqual({
      text: `No status available for ${builder}.`,
      source: "none",
    });
  });

  test("lastAssistant is No status when both transcript and screen are absent", async () => {
    const harness = createHarness();
    harness.processMemory.set(builder, LIVE_PROCESS);
    const result = await harness.service.status(builder);
    expect(result.ok && result.value.lastAssistant).toEqual({
      text: `No status available for ${builder}.`,
      source: "none",
    });
  });

  test("blank transcript and absent screen yields none", async () => {
    const harness = createHarness();
    harness.processMemory.set(builder, LIVE_PROCESS);
    harness.transcriptMemory.set(builder, "");
    const result = await harness.service.status(builder);
    expect(result.ok && result.value.lastAssistant.source).toBe("none");
  });
});

describe("status service: what a status reply claims", () => {
  test("no status reply contains thinking, idle or done as claimed state", async () => {
    const harness = createHarness();
    harness.processMemory.set(builder, LIVE_PROCESS);
    harness.screenMemory.setHash(builder, CLAIMED_SCREEN_HASH);
    harness.episodesMemory.set(builder, { label: "ep-7", startedAt: 1000 });
    harness.declarationsMemory.set(declarationFor(builder, { provider: "claude", workDir: "/home/m/x" }));
    harness.transcriptMemory.set(builder, "some assistant text");
    const first = await harness.service.status(builder);
    harness.transcriptMemory.set(builder, "   ");
    harness.screenMemory.setLastLine(builder, "fallback line");
    const second = await harness.service.status(builder);
    harness.transcriptMemory.remove(builder);
    harness.screenMemory.setLastLine(builder, undefined);
    const third = await harness.service.status(builder);
    const payloads = [first, second, third].map((entry) => JSON.stringify(statusValue(entry)));
    for (const payload of payloads) {
      expect(payload.includes("thinking")).toBe(false);
      expect(payload.includes("idle")).toBe(false);
      expect(DONE_CLAIM.exec(payload)).toBeNull();
    }
  });
});
