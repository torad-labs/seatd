import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { SeatName } from "#kernel/seat-name.ts";
import {
  adapterFor,
  appendLine,
  codexAssistantLine,
  codexRolloutPath,
  codexSessionMeta,
  codexUserLine,
  codexUserMessageEvent,
  locatedPath,
  pinnedIdOf,
  seatNamed,
  setModifiedAt,
  sizeOf,
  WRITTEN_FIRST_S,
  WRITTEN_LAST_S,
  WRITTEN_SECOND_S,
  withHome,
  writeTranscript,
} from "./_transcript-adapter-fixtures.ts";
import { normalizeTranscriptText } from "./transcript.policy.ts";

describe("transcript adapter locating a pinned codex rollout", () => {
  test("locate finds the pinned day-partitioned codex rollout", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/codex-work";
      const sessionId = "019a0000-0000-7000-8000-000000000001";
      const rollout = codexRolloutPath(homeDir, { day: "2026/10/16", sessionId });
      writeTranscript(rollout, [codexSessionMeta({ cwd: workDir }), codexUserLine("hello codex")]);
      const adapter = adapterFor(homeDir, () => ({
        provider: "codex",
        workDir,
        harnessSessionId: sessionId,
      }));
      expect(adapter.locate(seatNamed("builder-b"))).toEqual({ path: rollout });
    });
  });

  test("two codex seats sharing a workDir each locate their own rollout, whichever was written last", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/codex-work";
      const idA = "019a0000-0000-7000-8000-00000000000a";
      const idB = "019a0000-0000-7000-8000-00000000000b";
      const rolloutA = codexRolloutPath(homeDir, { day: "2026/10/12", sessionId: idA });
      const rolloutB = codexRolloutPath(homeDir, { day: "2026/10/16", sessionId: idB });
      writeTranscript(rolloutA, [codexSessionMeta({ cwd: workDir })]);
      writeTranscript(rolloutB, [codexSessionMeta({ cwd: workDir })]);
      setModifiedAt(rolloutA, WRITTEN_FIRST_S);
      setModifiedAt(rolloutB, WRITTEN_LAST_S);
      const adapter = adapterFor(homeDir, (seat: SeatName) => ({
        provider: "codex",
        workDir,
        harnessSessionId: pinnedIdOf(seat, { firstSeat: "builder-a", firstId: idA, otherId: idB }),
      }));
      expect(adapter.locate(seatNamed("builder-a"))).toEqual({ path: rolloutA });
      expect(adapter.locate(seatNamed("builder-b"))).toEqual({ path: rolloutB });
    });
  });
});

describe("transcript adapter following a codex seat's pin", () => {
  test("codex locate follows a restarted seat's new pin, and finds nothing while that rollout is not written", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/codex-work";
      const firstId = "019a0000-0000-7000-8000-0000000000c1";
      const restartedId = "019a0000-0000-7000-8000-0000000000c2";
      const first = codexRolloutPath(homeDir, { day: "2026/10/15", sessionId: firstId });
      const restarted = codexRolloutPath(homeDir, { day: "2026/10/16", sessionId: restartedId });
      writeTranscript(first, [codexSessionMeta({ cwd: workDir })]);
      setModifiedAt(first, WRITTEN_FIRST_S);
      let pin = firstId;
      const adapter = adapterFor(homeDir, () => ({ provider: "codex", workDir, harnessSessionId: pin }));
      expect(adapter.locate(seatNamed("builder-b"))?.path).toBe(first);

      pin = restartedId;
      expect(adapter.locate(seatNamed("builder-b"))).toBeUndefined();

      writeTranscript(restarted, [codexSessionMeta({ cwd: workDir })]);
      setModifiedAt(restarted, WRITTEN_SECOND_S);
      expect(adapter.locate(seatNamed("builder-b"))?.path).toBe(restarted);
    });
  });

  test("codex locate prefers the rollout named by the pinned harness session id", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/codex-work";
      const pinnedId = "019a0000-0000-7000-8000-0000000000aa";
      const pinned = codexRolloutPath(homeDir, { day: "2026/10/11", sessionId: pinnedId });
      const newer = codexRolloutPath(homeDir, {
        day: "2026/10/16",
        sessionId: "019a0000-0000-7000-8000-0000000000bb",
      });
      writeTranscript(pinned, [codexSessionMeta({ cwd: workDir })]);
      writeTranscript(newer, [codexSessionMeta({ cwd: workDir })]);
      setModifiedAt(pinned, WRITTEN_FIRST_S);
      setModifiedAt(newer, WRITTEN_LAST_S);
      const adapter = adapterFor(homeDir, () => ({ provider: "codex", workDir, harnessSessionId: pinnedId }));
      expect(adapter.locate(seatNamed("builder-b"))?.path).toBe(pinned);
    });
  });
});

describe("transcript adapter finding a codex rollout where it is, and not where it is not", () => {
  test("codex locate finds rollouts in an openclaw agent's codex home", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/.openclaw/workspace";
      const rollout = join(
        homeDir,
        ".openclaw",
        "agents",
        "scout",
        "agent",
        "codex-home",
        "sessions",
        "2026",
        "10",
        "15",
        "rollout-2026-10-15T01-02-03-019a0000-0000-7000-8000-000000000003.jsonl",
      );
      writeTranscript(rollout, [codexSessionMeta({ cwd: workDir })]);
      const adapter = adapterFor(homeDir, () => ({
        provider: "codex",
        workDir,
        harnessSessionId: "019a0000-0000-7000-8000-000000000003",
      }));
      expect(adapter.locate(seatNamed("builder-b"))?.path).toBe(rollout);
    });
  });

  test("a codex seat without a pin, or whose pinned rollout is not on disk, has no transcript", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/codex-work";
      const neighbour = codexRolloutPath(homeDir, {
        day: "2026/10/16",
        sessionId: "019a0000-0000-7000-8000-000000000004",
      });
      writeTranscript(neighbour, [codexSessionMeta({ cwd: workDir }), codexUserLine("another seat's turn")]);
      let pin: string | undefined;
      const adapter = adapterFor(homeDir, () => {
        if (pin === undefined) {
          return { provider: "codex", workDir };
        }
        return { provider: "codex", workDir, harnessSessionId: pin };
      });
      expect(adapter.locate(seatNamed("builder-b"))).toBeUndefined();
      pin = "019a0000-0000-7000-8000-0000000000ff";
      expect(adapter.locate(seatNamed("builder-b"))).toBeUndefined();
    });
  });
});

/** Codex writes the seat's workDir ahead of tens of KB of base instructions, so the first line is long. */
const LONG_INSTRUCTIONS_CHARS = 30_000;

describe("transcript adapter confirming a codex send", () => {
  test("a located codex rollout confirms a delivered message by the distinct-turn rule", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/codex-work";
      const sessionId = "019a0000-0000-7000-8000-000000000005";
      const stamped = "host: restart the build";
      const normalized = normalizeTranscriptText(stamped);
      const rollout = codexRolloutPath(homeDir, { day: "2026/10/16", sessionId });
      writeTranscript(rollout, [
        codexSessionMeta({ cwd: workDir, padding: LONG_INSTRUCTIONS_CHARS }),
        codexUserLine(stamped),
      ]);
      const adapter = adapterFor(homeDir, () => ({
        provider: "codex",
        workDir,
        harnessSessionId: sessionId,
      }));
      const path = locatedPath(adapter, "builder-b");
      const baselineBytes = sizeOf(adapter, path);
      const prior = adapter.countMatches(path, { fromByte: 0, toByte: baselineBytes, normalized });
      expect(prior).toBe(1);
      appendLine(rollout, codexUserLine(stamped));
      const nowBytes = sizeOf(adapter, path);
      expect(adapter.countMatches(path, { fromByte: 0, toByte: nowBytes, normalized })).toBe(prior + 1);
    });
  });
});

describe("transcript adapter counting a codex send written twice", () => {
  test("a codex send written both as a response item and as a user-message event counts once", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/codex-work";
      const sessionId = "019a0000-0000-7000-8000-000000000015";
      const stamped = "host: run the gate again";
      const normalized = normalizeTranscriptText(stamped);
      const rollout = codexRolloutPath(homeDir, { day: "2026/10/16", sessionId });
      // Codex 0.159 writes each user turn twice: the response item, then the completed UserMessage item.
      writeTranscript(rollout, [
        codexSessionMeta({ cwd: workDir }),
        codexUserLine(stamped),
        codexUserMessageEvent(stamped),
        codexAssistantLine("on it"),
      ]);
      const adapter = adapterFor(homeDir, () => ({
        provider: "codex",
        workDir,
        harnessSessionId: sessionId,
      }));
      const path = locatedPath(adapter, "builder-b");
      const firstSend = sizeOf(adapter, path);
      expect(adapter.countMatches(path, { fromByte: 0, toByte: firstSend, normalized })).toBe(1);

      // A second identical send is a second turn, and still counts once more, not twice.
      appendLine(rollout, codexUserLine(stamped));
      appendLine(rollout, codexUserMessageEvent(stamped));
      const secondSend = sizeOf(adapter, path);
      expect(adapter.countMatches(path, { fromByte: 0, toByte: secondSend, normalized })).toBe(2);
      expect(adapter.countMatches(path, { fromByte: firstSend, toByte: secondSend, normalized })).toBe(1);
    });
  });
});
