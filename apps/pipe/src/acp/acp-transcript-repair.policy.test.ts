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
});

test("a transcript whose last boundary is older than agy's compaction gets a new one after it", () => {
  const lines = [
    called("a", null, EARLY, "t0"),
    boundary("old", OLD_BOUNDARY),
    said("x", "old", MIDWAY),
    said("d", "x", AFTER),
    answered("r", "d", LATER, { toolUseId: "t0" }),
  ];
  const repaired = repair(lines, COMPACTION);

  expect(uuidsOf(repaired.lines)).toEqual(["a", "old", "x", "boundary-new", "summary-new", "d", "r"]);
  expect(lineWithUuid(repaired.lines, "boundary-new")).toMatchObject({ logicalParentUuid: "x" });
  expect(lineWithUuid(repaired.lines, "d")).toMatchObject({ parentUuid: "summary-new" });
  expect(lineWithUuid(repaired.lines, "r")).toMatchObject({ parentUuid: "d" });
});

test("a result written after agy compacted, for a call made before, stays before the boundary with its call", () => {
  const lines = [
    said("a", null, EARLY),
    called("b", "a", LATE, "t1"),
    said("d", "b", AFTER),
    answered("r", "d", LATER, { toolUseId: "t1" }),
    said("e", "r", LATEST),
  ];
  const repaired = repair(lines, COMPACTION);

  expect(uuidsOf(repaired.lines)).toEqual(["a", "b", "d", "r", "boundary-new", "summary-new", "e"]);
  expect(lineWithUuid(repaired.lines, "boundary-new")).toMatchObject({ logicalParentUuid: "r" });
  expect(lineWithUuid(repaired.lines, "e")).toMatchObject({ parentUuid: "summary-new" });
});

test("a transcript with nothing written since agy compacted ends with the boundary and summary", () => {
  const repaired = repair([said("a", null, EARLY), said("b", "a", MIDWAY)], COMPACTION);

  expect(uuidsOf(repaired.lines)).toEqual(["a", "b", "boundary-new", "summary-new"]);
});

test("a compaction agy gave no time for is left alone, since nothing says where it belongs", () => {
  const lines = [said("a", null, EARLY), said("b", "a", AFTER)];
  const repaired = repair(lines, { ...COMPACTION, createdAtMs: undefined });

  expect(repaired.isChanged).toBe(false);
  expect(repaired.lines).toEqual(lines);
});

test("each empty failed result after the last boundary says the tool failed; earlier and other results are kept", () => {
  const lines = [
    answered("x", null, EARLY, { toolUseId: "t0", content: "", isError: true }),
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
  for (const uuid of emptyFailed) {
    expect(resultContentOf(lineWithUuid(repaired.lines, uuid))).toBe("Tool failed");
  }
  const kept = lines.filter((line) => !emptyFailed.some((uuid) => line.includes(`"uuid":"${uuid}"`)));
  expect(repaired.lines.filter((line) => lines.includes(line))).toEqual(kept);
});

test("empty failed results written after agy compacted are filled once the new boundary is in", () => {
  const lines = [
    answered("x", null, EARLY, { toolUseId: "t0", content: "", isError: true }),
    answered("y", "x", AFTER, { toolUseId: "t1", content: "", isError: true }),
  ];
  const repaired = repair(lines, COMPACTION);

  expect(uuidsOf(repaired.lines)).toEqual(["x", "boundary-new", "summary-new", "y"]);
  expect(repaired.filledResults).toBe(1);
  expect(repaired.lines[0]).toBe(lines[0]);
  expect(resultContentOf(lineWithUuid(repaired.lines, "y"))).toBe("Tool failed");
});

test("a transcript the live bridge already compacted, with no empty failed results, comes back as it was", () => {
  const lines = [said("a", null, EARLY), boundary("live", JUST_AFTER), said("b", "live", AFTER)];
  const repaired = repair(lines, COMPACTION);

  expect(repaired.isChanged).toBe(false);
  expect(repaired.filledResults).toBe(0);
  expect(repaired.lines).toEqual(lines);
});

test("a repaired transcript needs nothing a second time", () => {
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
  expect(second.isChanged).toBe(false);
  expect(second.lines).toEqual(first.lines);
});

test("agy last handed a line before its own compaction stands at the summary once the compaction is in", () => {
  const repaired = repair(
    [said("a", null, EARLY), said("b", "a", MIDWAY), said("c", "b", AFTER)],
    COMPACTION,
  );

  expect(syncedUuidAfterMend(repaired, { summaryUuid: "summary-new", lastSyncedUuid: "b" })).toBe(
    "summary-new",
  );
  expect(syncedUuidAfterMend(repaired, { summaryUuid: "summary-new", lastSyncedUuid: null })).toBe(
    "summary-new",
  );
});

test("agy's place is kept when it was handed lines past its compaction, or when none went in", () => {
  const compacted = repair([said("a", null, EARLY), said("c", "a", AFTER)], COMPACTION);
  const filledOnly = repair(
    [answered("x", null, EARLY, { toolUseId: "t0", content: "", isError: true })],
    undefined,
  );

  expect(syncedUuidAfterMend(compacted, { summaryUuid: "summary-new", lastSyncedUuid: "c" })).toBeUndefined();
  expect(
    syncedUuidAfterMend(compacted, { summaryUuid: "summary-new", lastSyncedUuid: "gone" }),
  ).toBeUndefined();
  expect(
    syncedUuidAfterMend(filledOnly, { summaryUuid: "summary-new", lastSyncedUuid: null }),
  ).toBeUndefined();
});
