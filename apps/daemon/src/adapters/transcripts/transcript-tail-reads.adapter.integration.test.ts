/**
 * The transcript adapter's last reply on files far larger than the tail it reads, and a codex rollout
 * looked up by its pinned session as it comes and goes. The chunked counts over large files are in
 * transcript-reads.adapter.integration.test.ts.
 */

import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seatNamed } from "#kernel/_seat-names.ts";
import { hostObserver } from "./_process-scope-fixtures.ts";
import { codexRolloutPath, writeTranscript } from "./_transcript-adapter-fixtures.ts";
import { harnessLayoutOf } from "./_transcript-layouts.ts";
import {
  assistantTurn,
  filler,
  MIB,
  toolResult,
  WORK_DIR,
  withClaudeSeat,
} from "./_transcript-reads-fixtures.ts";
import { createTranscriptAdapter } from "./transcript.adapter.ts";

/** A tool result longer than the first tail window (256 KiB) that follows the reply. */
const TOOL_RESULT_PAST_FIRST_WINDOW_BYTES = 600_000;
const LONG_REPLY_WORDS = 100_000;
const OLDER_REPLY_PADDING_MIB = 3;
const SHORT_TOOL_RESULT_BYTES = 2000;
/** A quarter of a megabyte, the first tail window, between the older reply and the newest. */
const GAP_BETWEEN_REPLIES_BYTES = 262_144;
/** Tool results of about a megabyte each, enough to bury a reply beyond every tail window the adapter reads. */
const BURYING_BLOCKS = 6;
const BLOCK_SHORT_OF_MIB_BYTES = 100;
const BURIED_MIN_MIB = 5;

describe("transcript adapter last reply on large transcripts", () => {
  test("a long reply is returned whole as tool output pushes it through and beyond the tail windows", () => {
    withClaudeSeat((harness) => {
      const long = `start ${"word ".repeat(LONG_REPLY_WORDS)}end`;
      writeFileSync(harness.path, `${filler(MIB)}${assistantTurn(long)}`);
      expect(harness.adapter.readLatestAssistantText(harness.path)).toBe(long);

      appendFileSync(harness.path, toolResult(TOOL_RESULT_PAST_FIRST_WINDOW_BYTES));
      expect(harness.adapter.readLatestAssistantText(harness.path)).toBe(long);

      for (let block = 0; block < BURYING_BLOCKS; block += 1) {
        appendFileSync(harness.path, toolResult(MIB - BLOCK_SHORT_OF_MIB_BYTES));
      }
      expect(readFileSync(harness.path).length).toBeGreaterThan(BURIED_MIN_MIB * MIB);
      expect(harness.adapter.readLatestAssistantText(harness.path)).toBeUndefined();
    });
  });

  test("the newest reply wins in a large transcript, and a half-written final line is passed over", () => {
    withClaudeSeat((harness) => {
      writeFileSync(
        harness.path,
        `${filler(OLDER_REPLY_PADDING_MIB * MIB)}${assistantTurn("older")}${filler(GAP_BETWEEN_REPLIES_BYTES)}${assistantTurn("newest")}${toolResult(SHORT_TOOL_RESULT_BYTES)}`,
      );
      appendFileSync(
        harness.path,
        '{"type":"assistant","message":{"role":"assistant","content":[{"type":"te',
      );
      expect(harness.adapter.readLatestAssistantText(harness.path)).toBe("newest");
    });
  });
});

describe("transcript adapter codex rollout lookup", () => {
  test("a located rollout stops being located when it is gone, and a rollout written again is found", () => {
    const homeDir = mkdtempSync(join(tmpdir(), "seatd-transcript-codex-"));
    try {
      const sessionId = "019a0000-0000-7000-8000-0000000000e1";
      const adapter = createTranscriptAdapter({
        processObserver: hostObserver(),
        homeDir,
        layoutOf: harnessLayoutOf,
        getDeclaration: () => ({ provider: "codex", workDir: WORK_DIR, harnessSessionId: sessionId }),
      });
      const seat = seatNamed("builder-b");
      expect(adapter.locate(seat)).toBeUndefined();

      const first = codexRolloutPath(homeDir, { day: "2026/10/15", sessionId });
      writeTranscript(first, [{}]);
      expect(adapter.locate(seat)).toEqual({ path: first });
      expect(adapter.locate(seat)).toEqual({ path: first });

      unlinkSync(first);
      expect(adapter.locate(seat)).toBeUndefined();

      const second = codexRolloutPath(homeDir, { day: "2026/10/16", sessionId });
      writeTranscript(second, [{}]);
      expect(adapter.locate(seat)).toEqual({ path: second });
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
    }
  });
});
