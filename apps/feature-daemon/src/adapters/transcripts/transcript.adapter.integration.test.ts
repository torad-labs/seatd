import { describe, expect, test } from "bun:test";
import type { SeatName } from "#kernel/seat-name.ts";
import {
  adapterFor,
  assistantLine,
  claudePathFor,
  pinnedIdOf,
  seatNamed,
  setModifiedAt,
  sizeOf,
  userLine,
  WRITTEN_FIRST_S,
  WRITTEN_LAST_S,
  WRITTEN_THIRD_S,
  withHome,
  writeTranscript,
} from "./_transcript-adapter-fixtures.ts";
import { normalizeTranscriptText, slugifyWorkDir } from "./transcript.policy.ts";

describe("transcript adapter text and path rules", () => {
  test("normalize collapses whitespace and trims", () => {
    expect(normalizeTranscriptText("  hello   \n\t  world  ")).toBe("hello world");
    expect(normalizeTranscriptText("\n\n")).toBe("");
    expect(normalizeTranscriptText("a   b\tc\nd")).toBe("a b c d");
  });

  test("workDir slugs preserve ASCII letters and digits and replace each other UTF-16 unit", () => {
    expect(slugifyWorkDir("/home/u/.Projects/seatd2-caf\u00E9/\u{1F600}")).toBe(
      "-home-u--Projects-seatd2-caf----",
    );
  });
});

describe("transcript adapter locating a pinned claude session", () => {
  test("two claude seats sharing a workDir each locate their own transcript, whichever was written last", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      const idA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const idB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
      const transcriptA = claudePathFor(homeDir, { workDir, sessionId: idA });
      const transcriptB = claudePathFor(homeDir, { workDir, sessionId: idB });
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
  test("a claude seat without a harness session id has no transcript, though its workDir holds sessions", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/.cache/work";
      const neighbour = claudePathFor(homeDir, {
        workDir,
        sessionId: "22222222-2222-4222-8222-222222222222",
      });
      writeTranscript(neighbour, [userLine("another seat's session")]);
      const adapter = adapterFor(homeDir, (seat) => {
        if (seat === seatNamed("builder-a")) {
          return { provider: "claude", workDir };
        }
        return { provider: "claude", workDir, harnessSessionId: "  " };
      });
      expect(adapter.locate(seatNamed("builder-a"))).toBeUndefined();
      expect(adapter.locate(seatNamed("builder-b"))).toBeUndefined();
    });
  });
});

describe("transcript adapter keeping a transcript", () => {
  test("a seat whose profile names a layout, in either format, keeps a transcript even before its file exists", () => {
    withHome((homeDir) => {
      for (const provider of ["claude", "codex"]) {
        const adapter = adapterFor(homeDir, () => ({ provider, workDir: "/home/m/never-run-here" }));
        expect(adapter.locate(seatNamed("builder-a"))).toBeUndefined();
        expect(adapter.keepsTranscript(seatNamed("builder-a"))).toBe(true);
      }
    });
  });

  test("only a provider whose profile names no transcript layout keeps no transcript", () => {
    withHome((homeDir) => {
      const adapter = adapterFor(homeDir, () => ({
        provider: "shell",
        workDir: "/home/m/x",
        harnessSessionId: "s1",
      }));
      expect(adapter.locate(seatNamed("builder-a"))).toBeUndefined();
      expect(adapter.keepsTranscript(seatNamed("builder-a"))).toBe(false);
    });
  });

  test("a seat with no declaration, or one that cannot be read, is not known to keep none", () => {
    withHome((homeDir) => {
      const undeclared = adapterFor(homeDir, () => undefined);
      expect(undeclared.locate(seatNamed("builder-a"))).toBeUndefined();
      expect(undeclared.keepsTranscript(seatNamed("builder-a"))).toBe(true);
      const unreadable = adapterFor(homeDir, () => {
        throw new Error("the declarations cannot be read");
      });
      expect(unreadable.keepsTranscript(seatNamed("builder-a"))).toBe(true);
    });
  });
});
