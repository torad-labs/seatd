import { describe, expect, test } from "bun:test";
import { seatNamed } from "#kernel/_seat-names.ts";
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
  sizeOf,
  userLine,
  writeTranscript,
} from "./_transcript-adapter-fixtures.ts";
import { withHome } from "./_transcript-locator-fixtures.ts";
import { normalizeTranscriptText } from "./transcript.policy.ts";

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

describe("transcript adapter counting normalized text", () => {
  test("claude and codex adapters share Fleet normalization and distinct-turn semantics", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared";
      const claudeId = "claude-shared";
      const codexId = "019a0000-0000-7000-8000-000000000007";
      const codexRollout = codexRolloutPath(homeDir, { day: "2026/10/16", sessionId: codexId });
      const stamped = "deployer: please restart";
      const adapter = adapterFor(homeDir, (seat: SeatName) => {
        if (seat === seatNamed("c1")) {
          return { provider: "claude", workDir, harnessSessionId: claudeId };
        }
        if (seat === seatNamed("c2")) {
          return { provider: "codex", workDir, harnessSessionId: codexId };
        }
      });
      const normalized = adapter.normalize("  deployer:  please\nrestart  ");
      expect(normalized).toBe(stamped);
      const claudePath = locatedPath(adapter, "c1");
      writeTranscript(claudePath, [
        userLine("sender: deployer:   please   restart now"),
        userLine("deployer: please wait"),
        assistantLine(stamped),
        userLine("hi there"),
      ]);
      writeTranscript(codexRollout, [
        codexSessionMeta({ cwd: workDir }),
        codexUserLine("deployer:\nplease\trestart"),
      ]);
      const codexPath = locatedPath(adapter, "c2");
      expect(codexPath).toBe(codexRollout);
      const claudeSize = sizeOf(adapter, claudePath);
      const codexSize = sizeOf(adapter, codexPath);
      const countClaude = (text: string, fromByte = 0): number =>
        adapter.countMatches(claudePath, {
          fromByte,
          toByte: sizeOf(adapter, claudePath),
          normalized: adapter.normalize(text),
        });
      expect(countClaude(stamped)).toBe(1);
      expect(countClaude("hi")).toBe(0);
      expect(countClaude("hi there")).toBe(1);
      expect(countClaude("not present")).toBe(0);
      expect(adapter.countMatches(codexPath, { fromByte: 0, toByte: codexSize, normalized })).toBe(1);

      // Without UUIDs even identical repeats count, but the original baseline never counts as a new send.
      appendLine(claudePath, userLine(stamped));
      expect(countClaude(stamped)).toBe(2);
      expect(countClaude(stamped, claudeSize)).toBe(1);
      const secondBaseline = sizeOf(adapter, claudePath);
      appendLine(claudePath, userLine(stamped));
      expect(countClaude(stamped)).toBe(IDENTICAL_SENDS_WRITTEN);
      expect(countClaude(stamped, claudeSize)).toBe(2);
      expect(countClaude(stamped, secondBaseline)).toBe(1);
      expect(adapter.countMatches(claudePath, { fromByte: 0, toByte: claudeSize, normalized })).toBe(1);
    });
  });
});
