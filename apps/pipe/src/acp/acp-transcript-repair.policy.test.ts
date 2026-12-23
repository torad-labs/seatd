import { expect, test } from "bun:test";
import {
  AFTER,
  answered,
  at,
  BASE_MS,
  boundary,
  COMPACTED,
  called,
  contentOf,
  EARLY,
  JUST_AFTER,
  LATE,
  LATER,
  LATEST,
  lineWithUuid,
  MIDWAY,
  OLD_BOUNDARY,
  resultContentOf,
  SECOND_MS,
  said,
  uuidsOf,
} from "./_acp-transcript-lines.ts";
import type { Compaction } from "./acp-compaction.types.ts";
import {
  repairTranscriptLines,
  syncedUuidAfterMend,
  type TranscriptRepair,
} from "./acp-transcript-repair.policy.ts";

/*
 * The transcript repair a bridge runs when it opens a conversation an earlier bridge left damaged: it ends the
 * transcript where `agy` last compacted, keeping every result with its call, and gives each failed tool result
 * with no content the text the bridge writes for one now. A transcript that needs neither is left as it is.
 */

const AGY_HELD = 510_000;
const COMPACTION: Compaction = {
  summary: "agy's summary of the first hundred seconds",
  preTokens: AGY_HELD,
  createdAtMs: BASE_MS + COMPACTED * SECOND_MS,
};

function repair(lines: readonly string[], compaction: Compaction | undefined): TranscriptRepair {
  return repairTranscriptLines({
    lines,
    compaction,
    fallbackSessionId: "fallback",
    boundaryUuid: "boundary-new",
    summaryUuid: "summary-new",
  });
}

test("a transcript with no boundary yet ends at the first turn written after agy compacted", () => {
  const lines = [
    said("a", null, EARLY),
    called("b", "a", MIDWAY, "t1"),
    answered("c", "b", LATE, { toolUseId: "t1" }),
    said("d", "c", AFTER),
    said("e", "d", LATER),
  ];
  const repaired = repair(lines, COMPACTION);

  expect(repaired.isChanged).toBe(true);
  expect(uuidsOf(repaired.lines)).toEqual(["a", "b", "c", "boundary-new", "summary-new", "d", "e"]);
  expect(repaired.boundaryLine).toBe(uuidsOf(repaired.lines).indexOf("boundary-new") + 1);
  expect(lineWithUuid(repaired.lines, "boundary-new")).toMatchObject({
    type: "system",
    subtype: "compact_boundary",
    parentUuid: null,
    logicalParentUuid: "c",
    timestamp: at(COMPACTED),
    sessionId: "claude-1",
    cwd: "/work",
    compactMetadata: { preTokens: AGY_HELD },
  });
  const summary = lineWithUuid(repaired.lines, "summary-new");
  expect(summary).toMatchObject({ parentUuid: "boundary-new", isCompactSummary: true });
  expect(JSON.stringify(contentOf(summary))).toContain(COMPACTION.summary);
  expect(lineWithUuid(repaired.lines, "d")).toMatchObject({ parentUuid: "summary-new" });
  const rechained = said("d", "c", AFTER);
  expect(repaired.lines.filter((line) => lines.includes(line))).toEqual(
    lines.filter((line) => line !== rechained),
  );
  expect(repaired.reparented).toBe(1);
  // Only cursors behind the boundary move to the synthetic summary.
  const cursor = (lastSyncedUuid: string | null): string | undefined =>
    syncedUuidAfterMend(repaired, { summaryUuid: "summary-new", lastSyncedUuid });
  expect(cursor(null)).toBe("summary-new");
  expect(cursor("c")).toBe("summary-new");
  expect(cursor("d")).toBeUndefined();
  expect(cursor("gone")).toBeUndefined();
});

test("an undated or stale checkpoint leaves a live boundary alone; a newer one appends at the tail", () => {
  const lines = [said("a", null, EARLY), boundary("live", JUST_AFTER), said("b", "live", AFTER)];
  const undated = repair(lines, { ...COMPACTION, createdAtMs: undefined });
  expect(undated.isChanged).toBe(false);
  expect(undated.lines).toEqual(lines);

  const stale = repair(undated.lines, COMPACTION);
  expect(stale.isChanged).toBe(false);
  expect(stale.filledResults).toBe(0);
  expect(stale.lines).toEqual(lines);

  const repaired = repair(stale.lines, { ...COMPACTION, createdAtMs: Date.parse(at(LATER)) });
  expect(uuidsOf(repaired.lines)).toEqual(["a", "live", "b", "boundary-new", "summary-new"]);
  expect(lineWithUuid(repaired.lines, "boundary-new")).toMatchObject({ logicalParentUuid: "b" });
});

test("repair fills only live empty failures; a result for a pre-boundary call cannot delay the next compaction", () => {
  const lines = [
    called("prior", null, OLD_BOUNDARY, "t0"),
    answered("x", "prior", OLD_BOUNDARY, { toolUseId: "older", content: "", isError: true }),
    boundary("old", EARLY),
    called("a", "old", EARLY, "t1"),
    answered("b", "a", EARLY, { toolUseId: "t1", content: " ", isError: true }),
    called("c", "b", EARLY, "t2"),
    answered("d", "c", EARLY, { toolUseId: "t2", content: [{ type: "text", text: "" }], isError: true }),
    answered("e", "d", EARLY, { toolUseId: "t3", content: "", isError: false }),
    answered("f", "e", EARLY, { toolUseId: "t4", content: "permission denied", isError: true }),
  ];
  const emptyFailed = ["b", "d"];
  const repaired = repair(lines, undefined);

  expect(repaired.isChanged).toBe(true);
  expect(repaired.boundaryLine).toBeUndefined();
  expect(repaired.filledResults).toBe(emptyFailed.length);
  expect(syncedUuidAfterMend(repaired, { summaryUuid: "summary-new", lastSyncedUuid: null })).toBeUndefined();
  for (const uuid of emptyFailed) {
    expect(resultContentOf(lineWithUuid(repaired.lines, uuid))).toBe("Tool failed");
  }
  const kept = lines.filter((line) => !emptyFailed.some((uuid) => line.includes(`"uuid":"${uuid}"`)));
  expect(repaired.lines.filter((line) => lines.includes(line))).toEqual(kept);

  const compacted = repair(
    [...repaired.lines, said("g", "f", AFTER), answered("r", "g", LATER, { toolUseId: "t0" })],
    COMPACTION,
  );
  expect(uuidsOf(compacted.lines)).toEqual([...uuidsOf(lines), "boundary-new", "summary-new", "g", "r"]);
  expect(lineWithUuid(compacted.lines, "boundary-new")).toMatchObject({ logicalParentUuid: "f" });
  expect(lineWithUuid(compacted.lines, "g")).toMatchObject({ parentUuid: "summary-new" });
  expect(lineWithUuid(compacted.lines, "r")).toMatchObject({ parentUuid: "g" });
});

test("repair keeps a late reply with its call, fills failures past that boundary and is idempotent", () => {
  const lines = [
    said("a", null, EARLY),
    called("b", "a", LATE, "t1"),
    said("d", "b", AFTER),
    answered("r", "d", LATER, { toolUseId: "t1", content: "", isError: true }),
    answered("s", "r", LATEST, { toolUseId: "t2", content: "", isError: true }),
  ];
  const first = repair(lines, COMPACTION);
  const second = repairTranscriptLines({
    lines: first.lines,
    compaction: COMPACTION,
    fallbackSessionId: "fallback",
    boundaryUuid: "boundary-again",
    summaryUuid: "summary-again",
  });

  expect(first.isChanged).toBe(true);
  expect(uuidsOf(first.lines)).toEqual(["a", "b", "d", "r", "boundary-new", "summary-new", "s"]);
  expect(lineWithUuid(first.lines, "boundary-new")).toMatchObject({ logicalParentUuid: "r" });
  expect(lineWithUuid(first.lines, "s")).toMatchObject({ parentUuid: "summary-new" });
  expect(first.lines.slice(0, lines.length - 1)).toEqual(lines.slice(0, -1));
  expect(first.filledResults).toBe(1);
  expect(resultContentOf(lineWithUuid(first.lines, "r"))).toBe("");
  expect(resultContentOf(lineWithUuid(first.lines, "s"))).toBe("Tool failed");
  expect(second.isChanged).toBe(false);
  expect(second.lines).toEqual(first.lines);
});
