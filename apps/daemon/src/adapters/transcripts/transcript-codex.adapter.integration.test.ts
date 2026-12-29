import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { seatNamed } from "#kernel/_seat-names.ts";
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
  setModifiedAt,
  sizeOf,
  WRITTEN_FIRST_S,
  WRITTEN_LAST_S,
  WRITTEN_SECOND_S,
  writeTranscript,
} from "./_transcript-adapter-fixtures.ts";
import { withHome } from "./_transcript-locator-fixtures.ts";
import { normalizeTranscriptText } from "./transcript.policy.ts";
import { newestFirst } from "./transcript-files.ts";

describe("transcript adapter locating a pinned codex rollout", () => {
  test("the newest copy of each pinned rollout wins in a shared workDir, breaking ties by path", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/codex-work";
      const idA = "019a0000-0000-7000-8000-00000000000a";
      const idB = "019a0000-0000-7000-8000-00000000000b";
      const rolloutA = codexRolloutPath(homeDir, { day: "2026/10/12", sessionId: idA });
      const rolloutB = codexRolloutPath(homeDir, { day: "2026/10/16", sessionId: idB });
      // A newer folder need not contain the last write, and two copies can have the same mtime.
      const staleA = codexRolloutPath(homeDir, { day: "2026/10/17", sessionId: idA });
      const tiedB = codexRolloutPath(homeDir, { day: "2026/10/14", sessionId: idB });
      writeTranscript(staleA, [codexSessionMeta({ cwd: workDir })]);
      writeTranscript(tiedB, [codexSessionMeta({ cwd: workDir })]);
      setModifiedAt(staleA, WRITTEN_FIRST_S);
      setModifiedAt(tiedB, WRITTEN_LAST_S);
      writeTranscript(rolloutA, [codexSessionMeta({ cwd: workDir })]);
      writeTranscript(rolloutB, [codexSessionMeta({ cwd: workDir })]);
      setModifiedAt(rolloutA, WRITTEN_SECOND_S);
      setModifiedAt(rolloutB, WRITTEN_LAST_S);
      const adapter = adapterFor(homeDir, (seat: SeatName) => ({
        provider: "codex",
        workDir,
        harnessSessionId: pinnedIdOf(seat, { firstSeat: "builder-a", firstId: idA, otherId: idB }),
      }));
      expect(adapter.locate(seatNamed("builder-a"))).toEqual({ path: rolloutA });
      expect(adapter.locate(seatNamed("builder-b"))).toEqual({ path: rolloutB });
      // Directory iteration order varies across filesystems. Neither order may change the tied winner.
      expect(newestFirst([tiedB, rolloutB])).toEqual(newestFirst([rolloutB, tiedB]));
    });
  });
});

describe("transcript adapter following a codex seat's pin", () => {
  test("a seat takes only its current pin, even when a restart moves it to an agent's Codex home", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/codex-work";
      const firstId = "019a0000-0000-7000-8000-0000000000c1";
      const restartedId = "019a0000-0000-7000-8000-0000000000c2";
      const first = codexRolloutPath(homeDir, { day: "2026/10/15", sessionId: firstId });
      const restarted = join(
        homeDir,
        ".openclaw/agents/scout/agent/codex-home/sessions/2026/10/16",
        `rollout-2026-10-16T01-02-03-${restartedId}.jsonl`,
      );
      writeTranscript(first, [codexSessionMeta({ cwd: workDir }), codexUserLine("an earlier turn")]);
      setModifiedAt(first, WRITTEN_FIRST_S);
      let pin: string | undefined;
      const adapter = adapterFor(homeDir, () => {
        if (pin === undefined) {
          return { provider: "codex", workDir };
        }
        return { provider: "codex", workDir, harnessSessionId: pin };
      });
      expect(adapter.locate(seatNamed("builder-b"))).toBeUndefined();
      pin = firstId;
      expect(adapter.locate(seatNamed("builder-b"))?.path).toBe(first);

      pin = restartedId;
      expect(adapter.locate(seatNamed("builder-b"))).toBeUndefined();

      writeTranscript(restarted, [codexSessionMeta({ cwd: workDir })]);
      setModifiedAt(restarted, WRITTEN_SECOND_S);
      expect(adapter.locate(seatNamed("builder-b"))?.path).toBe(restarted);
    });
  });
});

/** Codex writes the seat's workDir ahead of tens of KB of base instructions, so the first line is long. */
const LONG_INSTRUCTIONS_CHARS = 30_000;

describe("transcript adapter counting a codex send written twice", () => {
  test("a codex send written both as a response item and as a user-message event counts once", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/codex-work";
      const sessionId = "019a0000-0000-7000-8000-000000000015";
      const stamped = "host: run the gate again";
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
      const count = (): number =>
        adapter.countMatches(path, { fromByte: 0, toByte: sizeOf(adapter, path), normalized });
      expect(count()).toBe(1);
      // Codex 0.159 writes each user turn twice: the response item, then the completed UserMessage item.
      appendLine(rollout, codexUserMessageEvent(stamped));
      appendLine(rollout, codexAssistantLine("on it"));
      const firstSend = sizeOf(adapter, path);
      expect(adapter.countMatches(path, { fromByte: 0, toByte: firstSend, normalized })).toBe(1);

      // A second identical send is a second turn, and still counts once more, not twice.
      appendLine(rollout, codexUserLine(stamped));
      expect(count()).toBe(2);
      appendLine(rollout, codexUserMessageEvent(stamped));
      const secondSend = sizeOf(adapter, path);
      expect(adapter.countMatches(path, { fromByte: 0, toByte: secondSend, normalized })).toBe(2);
      expect(adapter.countMatches(path, { fromByte: firstSend, toByte: secondSend, normalized })).toBe(1);
    });
  });
});
