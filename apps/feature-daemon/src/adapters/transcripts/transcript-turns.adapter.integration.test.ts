import { describe, expect, test } from "bun:test";
import type { SeatName } from "#kernel/seat-name.ts";
import {
  adapterFor,
  appendLine,
  assistantLine,
  claudeQueuedLine,
  claudeUserLine,
  codexRolloutPath,
  codexSessionMeta,
  codexUserLine,
  locatedPath,
  seatNamed,
  sizeOf,
  userLine,
  withHome,
  writeTranscript,
} from "./_transcript-adapter-fixtures.ts";
import { normalizeTranscriptText } from "./transcript.policy.ts";

/** The matching turns a transcript holds once the same message has been sent three times. */
const IDENTICAL_SENDS_WRITTEN = 3;

describe("transcript adapter confirming a claude send", () => {
  test("a claude turn written again with the same uuid counts once, and never as a new send", () => {
    withHome((homeDir) => {
      const stamped = "host: ship the fix";
      const normalized = normalizeTranscriptText(stamped);
      const adapter = adapterFor(homeDir, () => ({
        provider: "claude",
        workDir: "/home/m/x",
        harnessSessionId: "sess-uuid",
      }));
      const path = locatedPath(adapter, "builder-a");
      writeTranscript(path, [claudeUserLine(stamped, "turn-1"), assistantLine("done")]);
      const baselineBytes = sizeOf(adapter, path);
      const prior = adapter.countMatches(path, { fromByte: 0, toByte: baselineBytes, normalized });
      expect(prior).toBe(1);

      // Claude writes the same turn again further on: the count from the start does not grow past the prior.
      appendLine(path, claudeUserLine(stamped, "turn-1"));
      const afterCopy = sizeOf(adapter, path);
      expect(adapter.countMatches(path, { fromByte: 0, toByte: afterCopy, normalized })).toBe(prior);

      // A real second send has its own uuid and counts.
      appendLine(path, claudeUserLine(stamped, "turn-2"));
      const afterSend = sizeOf(adapter, path);
      expect(adapter.countMatches(path, { fromByte: 0, toByte: afterSend, normalized })).toBe(prior + 1);

      // A fresh adapter, which remembers nothing, counts the same.
      const fresh = adapterFor(homeDir, () => ({
        provider: "claude",
        workDir: "/home/m/x",
        harnessSessionId: "sess-uuid",
      }));
      expect(fresh.countMatches(path, { fromByte: 0, toByte: afterSend, normalized })).toBe(2);
    });
  });
});

describe("transcript adapter confirming words claude took while a turn ran", () => {
  test("they count as a turn, once for their source uuid, and claude's own notifications never", () => {
    withHome((homeDir) => {
      const stamped = "host: ship the fix";
      const normalized = normalizeTranscriptText(stamped);
      const adapter = adapterFor(homeDir, () => ({
        provider: "claude",
        workDir: "/home/m/x",
        harnessSessionId: "sess-queued",
      }));
      const path = locatedPath(adapter, "builder-a");
      const countAll = (): number =>
        adapter.countMatches(path, { fromByte: 0, toByte: sizeOf(adapter, path), normalized });
      writeTranscript(path, [
        claudeUserLine("an earlier note", "turn-0"),
        claudeQueuedLine(stamped, { sourceUuid: "notice-1", commandMode: "task-notification" }),
      ]);
      expect(countAll()).toBe(0);

      appendLine(path, claudeQueuedLine(stamped, { sourceUuid: "words-1" }));
      expect(countAll()).toBe(1);
      // The same words recorded again, on a line of a new uuid, are the same send.
      appendLine(path, claudeQueuedLine(stamped, { sourceUuid: "words-1" }));
      expect(countAll()).toBe(1);
      // Words given as content blocks, as with an image beside them, are a second send.
      appendLine(path, claudeQueuedLine([{ type: "text", text: stamped }], { sourceUuid: "words-2" }));
      expect(countAll()).toBe(2);
    });
  });
});

describe("transcript adapter counting with Fleet normalization", () => {
  test("countMatches counts distinct user turns with Fleet normalization", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/x";
      const sessionId = "sess-count";
      const adapter = adapterFor(homeDir, () => ({
        provider: "claude",
        workDir,
        harnessSessionId: sessionId,
      }));
      const path = locatedPath(adapter, "builder-a");
      writeTranscript(path, [userLine("  hello   world  "), assistantLine("hi"), userLine("second message")]);
      const size = sizeOf(adapter, path);
      const normalized = adapter.normalize("hello world");
      expect(normalized).toBe("hello world");
      expect(adapter.countMatches(path, { fromByte: 0, toByte: size, normalized })).toBe(1);
      expect(
        adapter.countMatches(path, {
          fromByte: 0,
          toByte: size,
          normalized: adapter.normalize("second message"),
        }),
      ).toBe(1);
      expect(
        adapter.countMatches(path, {
          fromByte: 0,
          toByte: size,
          normalized: adapter.normalize("not present"),
        }),
      ).toBe(0);
    });
  });

  test("countMatches uses containment: stamped text inside longer turn counts", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/x";
      const sessionId = "sess-contain";
      const adapter = adapterFor(homeDir, () => ({
        provider: "claude",
        workDir,
        harnessSessionId: sessionId,
      }));
      const path = locatedPath(adapter, "builder-a");
      writeTranscript(path, [userLine("sender: hello world extra")]);
      const size = sizeOf(adapter, path);
      expect(
        adapter.countMatches(path, {
          fromByte: 0,
          toByte: size,
          normalized: adapter.normalize("hello world"),
        }),
      ).toBe(1);
    });
  });
});

describe("transcript adapter counting text too short to tell turns apart", () => {
  test("countMatches returns 0 for short normalized text (<4)", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/x";
      const sessionId = "sess-short";
      const adapter = adapterFor(homeDir, () => ({
        provider: "claude",
        workDir,
        harnessSessionId: sessionId,
      }));
      const path = locatedPath(adapter, "builder-a");
      writeTranscript(path, [userLine("hi")]);
      const size = sizeOf(adapter, path);
      expect(
        adapter.countMatches(path, { fromByte: 0, toByte: size, normalized: adapter.normalize("hi") }),
      ).toBe(0);
    });
  });

  test("claude and codex adapters share Fleet normalization and distinct-turn semantics", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared";
      const claudeId = "claude-shared";
      const codexId = "019a0000-0000-7000-8000-000000000007";
      const codexRollout = codexRolloutPath(homeDir, { day: "2026/10/16", sessionId: codexId });
      const stamped = "deployer: please restart";
      const normalized = normalizeTranscriptText(stamped);
      const adapter = adapterFor(homeDir, (seat: SeatName) => {
        if (seat === seatNamed("c1")) {
          return { provider: "claude", workDir, harnessSessionId: claudeId };
        }
        if (seat === seatNamed("c2")) {
          return { provider: "codex", workDir, harnessSessionId: codexId };
        }
      });
      const claudePath = locatedPath(adapter, "c1");
      // Write same stamped message to both, with extra whitespace variations
      writeTranscript(claudePath, [userLine("deployer:   please   restart")]);
      writeTranscript(codexRollout, [
        codexSessionMeta({ cwd: workDir }),
        codexUserLine("deployer:\nplease\trestart"),
      ]);
      const codexPath = locatedPath(adapter, "c2");
      expect(codexPath).toBe(codexRollout);
      const claudeSize = sizeOf(adapter, claudePath);
      const codexSize = sizeOf(adapter, codexPath);
      expect(adapter.countMatches(claudePath, { fromByte: 0, toByte: claudeSize, normalized })).toBe(1);
      expect(adapter.countMatches(codexPath, { fromByte: 0, toByte: codexSize, normalized })).toBe(1);
    });
  });
});

describe("transcript adapter counting identical repeat messages", () => {
  test("countMatches counts distinct turns for identical repeat messages", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/x";
      const sessionId = "sess-repeat";
      const stamped = "host: deploy please";
      const normalized = normalizeTranscriptText(stamped);
      const adapter = adapterFor(homeDir, () => ({
        provider: "claude",
        workDir,
        harnessSessionId: sessionId,
      }));
      const path = locatedPath(adapter, "builder-a");

      // Baseline file has one occurrence.
      writeTranscript(path, [userLine(stamped)]);
      const baselineBytes = sizeOf(adapter, path);
      const baselineCount = adapter.countMatches(path, { fromByte: 0, toByte: baselineBytes, normalized });
      expect(baselineCount).toBe(1);

      // Append same message again: file now has two distinct turns with same normalized text.
      appendLine(path, userLine(stamped));
      const currentBytes = sizeOf(adapter, path);
      const total = adapter.countMatches(path, { fromByte: 0, toByte: currentBytes, normalized });
      expect(total).toBe(2);

      // The distinct-turn rule: a new message needs a new turn after baseline.
      // After baseline, total (2) > prior (1) holds, so the message is confirmed.
      expect(total > baselineCount).toBe(true);

      // If we take baseline again after two messages, a third identical needs its own turn.
      const secondBaseline = total;
      appendLine(path, userLine(stamped));
      const afterThird = sizeOf(adapter, path);
      const afterThirdTotal = adapter.countMatches(path, { fromByte: 0, toByte: afterThird, normalized });
      expect(afterThirdTotal).toBe(IDENTICAL_SENDS_WRITTEN);
      expect(afterThirdTotal > secondBaseline).toBe(true);
    });
  });
});

describe("transcript adapter counting from a baseline", () => {
  test("countMatches respects fromByte/toByte slicing and baseline semantics", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/x";
      const sessionId = "sess-baseline";
      const stamped = "host: ping";
      const normalized = normalizeTranscriptText(stamped);
      const adapter = adapterFor(homeDir, () => ({
        provider: "claude",
        workDir,
        harnessSessionId: sessionId,
      }));
      const path = locatedPath(adapter, "builder-a");
      writeTranscript(path, [userLine(stamped), assistantLine("pong")]);
      const baseline = sizeOf(adapter, path);
      const prior = adapter.countMatches(path, { fromByte: 0, toByte: baseline, normalized });
      expect(prior).toBe(1);

      // Append another ping
      appendLine(path, userLine(stamped));
      const now = sizeOf(adapter, path);
      // Only new turn after baseline should be counted as new: total - prior
      const total = adapter.countMatches(path, { fromByte: 0, toByte: now, normalized });
      const afterBaseline = adapter.countMatches(path, { fromByte: baseline, toByte: now, normalized });
      expect(total).toBe(2);
      expect(afterBaseline).toBe(1);
    });
  });
});
