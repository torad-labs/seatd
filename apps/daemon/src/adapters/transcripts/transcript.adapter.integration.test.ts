import { describe, expect, test } from "bun:test";
import { seatNamed } from "#kernel/_seat-names.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import {
  adapterFor,
  assistantLine,
  pinnedIdOf,
  setModifiedAt,
  sizeOf,
  userLine,
  WRITTEN_FIRST_S,
  WRITTEN_LAST_S,
  WRITTEN_THIRD_S,
  writeTranscript,
} from "./_transcript-adapter-fixtures.ts";
import { claudeTranscriptPath, withHome } from "./_transcript-locator-fixtures.ts";
import { normalizeTranscriptText } from "./transcript.policy.ts";

describe("transcript adapter text and path rules", () => {
  test("whitespace collapses in text, and each UTF-16 unit but ASCII letters and digits is a dash in a path", () => {
    expect(normalizeTranscriptText("  hello   \n\t  world  ")).toBe("hello world");
    expect(normalizeTranscriptText("\n\n")).toBe("");
    expect(normalizeTranscriptText("a   b\tc\nd")).toBe("a b c d");
    withHome((homeDir) => {
      for (const [workDir, slug] of [
        ["/home/m/x", "-home-m-x"],
        ["/home/m/.cache/work", "-home-m--cache-work"],
        ["/home/m/.openclaw/x", "-home-m--openclaw-x"],
        ["/home/user/Projects/seatd2", "-home-user-Projects-seatd2"],
        ["/home/u/proj-\u{1F600}", "-home-u-proj---"],
        ["/home/u/caf\u00E9", "-home-u-caf-"],
        ["/home/u/.Projects/seatd2-caf\u00E9/\u{1F600}", "-home-u--Projects-seatd2-caf----"],
      ] as const) {
        const adapter = adapterFor(homeDir, () => ({
          provider: "claude",
          workDir,
          harnessSessionId: "sess-123",
        }));
        expect(adapter.locate(seatNamed("builder-a")), workDir).toEqual({
          path: `${homeDir}/.claude/projects/${slug}/sess-123.jsonl`,
        });
      }
    });
  });
});

describe("transcript adapter locating a pinned claude session", () => {
  test("two claude seats sharing a workDir each locate their own transcript, whichever was written last", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      const idA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const idB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
      const transcriptA = claudeTranscriptPath(homeDir, workDir, idA);
      const transcriptB = claudeTranscriptPath(homeDir, workDir, idB);
      const stamped = "host: restart the build";
      const normalized = normalizeTranscriptText(stamped);
      writeTranscript(transcriptB, [userLine(stamped), assistantLine("neighbour reply")]);
      setModifiedAt(transcriptB, WRITTEN_THIRD_S);
      const adapter = adapterFor(homeDir, (seat: SeatName) => ({
        provider: "claude",
        workDir,
        harnessSessionId: pinnedIdOf(seat, { firstSeat: "builder-a", firstId: idA, otherId: idB }),
      }));
      expect(adapter.locate(seatNamed("builder-a"))).toEqual({ path: transcriptA });
      expect(adapter.size(transcriptA)).toBeUndefined();

      writeTranscript(transcriptA, [userLine("earlier"), assistantLine("own reply")]);
      setModifiedAt(transcriptA, WRITTEN_FIRST_S);
      setModifiedAt(transcriptB, WRITTEN_LAST_S);
      expect(adapter.locate(seatNamed("builder-a"))).toEqual({ path: transcriptA });
      expect(adapter.size(transcriptA)).toBeGreaterThan(0);
      expect(adapter.locate(seatNamed("builder-b"))).toEqual({ path: transcriptB });
      // The newer file must supply neither confirmations nor assistant replies to its neighbor.
      const matches = (path: string): number =>
        adapter.countMatches(path, { fromByte: 0, toByte: sizeOf(adapter, path), normalized });
      expect(matches(transcriptA)).toBe(0);
      expect(matches(transcriptB)).toBe(1);
      expect(adapter.readLatestAssistantText(transcriptA)).toBe("own reply");
      expect(adapter.readLatestAssistantText(transcriptB)).toBe("neighbour reply");
    });
  });
});

describe("transcript adapter never takes a neighbour's claude session for a seat's own", () => {
  test("an absent or blank pin never borrows a neighbour's file, and a new pin has its own path", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/.cache/work";
      const neighbour = claudeTranscriptPath(homeDir, workDir, "22222222-2222-4222-8222-222222222222");
      writeTranscript(neighbour, [userLine("another seat's session")]);
      setModifiedAt(neighbour, WRITTEN_THIRD_S);
      let pin: string | undefined;
      const adapter = adapterFor(homeDir, () => {
        if (pin === undefined) {
          return { provider: "claude", workDir };
        }
        return { provider: "claude", workDir, harnessSessionId: pin };
      });
      expect(adapter.locate(seatNamed("builder-a"))).toBeUndefined();
      pin = "  ";
      expect(adapter.locate(seatNamed("builder-a"))).toBeUndefined();
      pin = "pinned-session";
      const pinned = claudeTranscriptPath(homeDir, workDir, pin);
      const before = adapter.locate(seatNamed("builder-a"));
      expect(before?.path).toBe(pinned);
      expect(adapter.size(pinned)).toBeUndefined();
      writeTranscript(pinned, [userLine("pinned")]);
      setModifiedAt(pinned, WRITTEN_FIRST_S);
      expect(adapter.locate(seatNamed("builder-a"))?.path).toBe(pinned);
      expect(adapter.size(pinned)).toBeGreaterThan(0);
    });
  });
});

describe("transcript adapter keeping a transcript", () => {
  test("without a file, only a known profile with no transcript layout rules one out", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/never-run-here";
      const seat = seatNamed("builder-a");
      for (const [label, provider, keeps] of [
        ["Claude", { provider: "claude", workDir }, true],
        ["Codex", { provider: "codex", workDir }, true],
        ["shell", { provider: "shell", workDir }, false],
        ["pinned shell", { provider: "shell", workDir, harnessSessionId: "s1" }, false],
        ["undeclared", undefined, true],
        ["unreadable", "unreadable", true],
      ] as const) {
        const adapter = adapterFor(homeDir, () => {
          if (provider === "unreadable") {
            throw new Error("the declarations cannot be read");
          }
          return provider;
        });
        expect(adapter.locate(seat), label).toBeUndefined();
        expect(adapter.keepsTranscript(seat), label).toBe(keeps);
      }
    });
  });
});
