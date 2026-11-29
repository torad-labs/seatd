import { describe, expect, test } from "bun:test";
import type { SeatName } from "#kernel/seat-name.ts";
import {
  adapterFor,
  assistantLine,
  claudePathFor,
  locatedPath,
  pinnedIdOf,
  seatNamed,
  setModifiedAt,
  sizeOf,
  userLine,
  WRITTEN_FIRST_S,
  WRITTEN_LAST_S,
  WRITTEN_SECOND_S,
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

  test("workDir slug replaces every non-alphanum with dash", () => {
    expect(slugifyWorkDir("/home/m/.openclaw/x")).toBe("-home-m--openclaw-x");
    expect(slugifyWorkDir("/home/user/Projects/seatd")).toBe("-home-user-Projects-seatd");
  });

  test("workDir slug gives a dash for each UTF-16 unit, so a character outside the BMP gives two", () => {
    expect(slugifyWorkDir("/home/u/proj-\u{1F600}")).toBe("-home-u-proj---");
    expect(slugifyWorkDir("/home/u/caf\u00E9")).toBe("-home-u-caf-");
  });
});

describe("transcript adapter locating a pinned claude session", () => {
  test("locate returns the pinned claude session path under the workDir slug", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/x";
      const sessionId = "sess-123";
      const adapter = adapterFor(homeDir, (seat: SeatName) => {
        if (seat === seatNamed("builder-a")) {
          return { provider: "claude", workDir, harnessSessionId: sessionId };
        }
      });
      const source = adapter.locate(seatNamed("builder-a"));
      expect(source).toBeDefined();
      expect(source?.path).toBe(claudePathFor(homeDir, { workDir, sessionId }));
    });
  });

  test("two claude seats sharing a workDir each locate their own transcript, whichever was written last", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      const idA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const idB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
      const transcriptA = claudePathFor(homeDir, { workDir, sessionId: idA });
      const transcriptB = claudePathFor(homeDir, { workDir, sessionId: idB });
      writeTranscript(transcriptA, [userLine("for a")]);
      writeTranscript(transcriptB, [userLine("for b")]);
      setModifiedAt(transcriptA, WRITTEN_FIRST_S);
      setModifiedAt(transcriptB, WRITTEN_SECOND_S);
      const adapter = adapterFor(homeDir, (seat: SeatName) => ({
        provider: "claude",
        workDir,
        harnessSessionId: pinnedIdOf(seat, { firstSeat: "builder-a", firstId: idA, otherId: idB }),
      }));
      expect(adapter.locate(seatNamed("builder-a"))).toEqual({ path: transcriptA });
      expect(adapter.locate(seatNamed("builder-b"))).toEqual({ path: transcriptB });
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
      const adapter = adapterFor(homeDir, () => ({ provider: "claude", workDir }));
      expect(adapter.locate(seatNamed("builder-a"))).toBeUndefined();
      expect(slugifyWorkDir(workDir)).toBe("-home-m--cache-work");
    });
  });

  test("a blank harness session id counts as none", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/x";
      writeTranscript(
        claudePathFor(homeDir, { workDir, sessionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" }),
        [userLine("neighbour")],
      );
      const adapter = adapterFor(homeDir, () => ({ provider: "claude", workDir, harnessSessionId: "  " }));
      expect(adapter.locate(seatNamed("builder-a"))).toBeUndefined();
    });
  });
});

describe("transcript adapter on a pinned claude session beside a neighbour's", () => {
  test("a pinned claude session that is not written yet keeps its own path, never a neighbour's newer one", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/x";
      const pinned = claudePathFor(homeDir, { workDir, sessionId: "pinned-session" });
      const neighbour = claudePathFor(homeDir, {
        workDir,
        sessionId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
      });
      writeTranscript(neighbour, [userLine("neighbour's turn")]);
      setModifiedAt(neighbour, WRITTEN_THIRD_S);
      const adapter = adapterFor(homeDir, () => ({
        provider: "claude",
        workDir,
        harnessSessionId: "pinned-session",
      }));
      const before = adapter.locate(seatNamed("builder-a"));
      expect(before?.path).toBe(pinned);
      expect(adapter.size(pinned)).toBeUndefined();
      writeTranscript(pinned, [userLine("pinned")]);
      setModifiedAt(pinned, WRITTEN_FIRST_S);
      expect(adapter.locate(seatNamed("builder-a"))?.path).toBe(pinned);
      expect(adapter.size(pinned)).toBeGreaterThan(0);
    });
  });

  test("a neighbour's newer claude transcript neither confirms the seat's delivery nor supplies its last reply", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/shared-checkout";
      const ownId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const stamped = "host: restart the build";
      const normalized = normalizeTranscriptText(stamped);
      const own = claudePathFor(homeDir, { workDir, sessionId: ownId });
      const neighbour = claudePathFor(homeDir, {
        workDir,
        sessionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      });
      writeTranscript(own, [userLine("earlier"), assistantLine("own reply")]);
      writeTranscript(neighbour, [userLine(stamped), assistantLine("neighbour reply")]);
      setModifiedAt(own, WRITTEN_FIRST_S);
      setModifiedAt(neighbour, WRITTEN_LAST_S);
      const adapter = adapterFor(homeDir, () => ({ provider: "claude", workDir, harnessSessionId: ownId }));
      const path = locatedPath(adapter, "builder-a");
      const size = sizeOf(adapter, path);
      expect(adapter.countMatches(path, { fromByte: 0, toByte: size, normalized })).toBe(0);
      expect(adapter.readLatestAssistantText(path)).toBe("own reply");
    });
  });
});

describe("transcript adapter locating nothing", () => {
  test("locate returns undefined for a provider whose profile names no transcript layout", () => {
    withHome((homeDir) => {
      const adapter = adapterFor(homeDir, () => ({
        provider: "shell",
        workDir: "/home/m/x",
        harnessSessionId: "s1",
      }));
      expect(adapter.locate(seatNamed("builder-a"))).toBeUndefined();
    });
  });

  test("locate returns undefined when there is no harness session id and no transcript on disk", () => {
    withHome((homeDir) => {
      const adapter = adapterFor(homeDir, () => ({ provider: "claude", workDir: "/home/m/x" }));
      expect(adapter.locate(seatNamed("builder-a"))).toBeUndefined();
    });
  });

  test("locate returns undefined when declaration is missing", () => {
    withHome((homeDir) => {
      const adapter = adapterFor(homeDir, () => undefined);
      expect(adapter.locate(seatNamed("builder-a"))).toBeUndefined();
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
      const adapter = adapterFor(homeDir, () => ({ provider: "shell", workDir: "/home/m/x" }));
      expect(adapter.keepsTranscript(seatNamed("builder-a"))).toBe(false);
    });
  });

  test("a seat with no declaration, or one that cannot be read, is not known to keep none", () => {
    withHome((homeDir) => {
      const undeclared = adapterFor(homeDir, () => undefined);
      expect(undeclared.keepsTranscript(seatNamed("builder-a"))).toBe(true);
      const unreadable = adapterFor(homeDir, () => {
        throw new Error("the declarations cannot be read");
      });
      expect(unreadable.keepsTranscript(seatNamed("builder-a"))).toBe(true);
    });
  });
});
