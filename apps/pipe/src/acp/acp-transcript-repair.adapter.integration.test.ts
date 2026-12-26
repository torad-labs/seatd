import { afterAll, expect, test } from "bun:test";
import { fixtureBrainOf } from "../adapters/agy-state/_agy-state-fixture.ts";
import {
  AFTER,
  answered,
  at,
  COMPACTED,
  called,
  contentOf,
  EARLY,
  LATER,
  LATEST,
  lineWithUuid,
  MIDWAY,
  resultContentOf,
  said,
  uuidsOf,
} from "./_acp-transcript-lines.ts";
import { createTranslatorAgyState } from "./acp-agy-state.adapter.ts";
import { wireObject } from "./acp-json.policy.ts";
import { repairTranscriptFile, type TranscriptRepairRoots } from "./acp-transcript-repair.adapter.ts";
import { createTranscriptStore } from "./acp-transcript-store.adapter.ts";

/*
 * Integration test for `acp-transcript-repair.adapter.ts` on real files: a bridge opening a transcript an earlier
 * bridge left damaged reads `agy`'s last compaction from its logs, keeps a private copy of the transcript under
 * seatd's state folder, and replaces the transcript with the mended one. A transcript that needs nothing is not
 * written, and nothing that goes wrong changes the file or fails the open.
 */

const AGY_ID = "agy-1";
const FULL_SUMMARY = "the whole of agy's summary, which transcript.jsonl cut short";
const AGY_INPUT_TOKENS = 500_000;
const AGY_CACHED_TOKENS = 10_000;
const CHECKPOINT_STEP = 42;
const NOW = 7;
const OCTAL = 8;
const OWNER_ONLY = "600";
const scratchDirs: string[] = [];

// Integration tests run concurrently, so folders are removed once every test is done.
afterAll(async () => {
  await Promise.all(scratchDirs.splice(0).map((dir) => Bun.$`rm -rf ${dir}`.quiet()));
});

interface Place {
  readonly root: string;
  readonly transcriptPath: string;
  readonly roots: TranscriptRepairRoots;
}

async function placeWithAgyCompaction(): Promise<Place> {
  const root = `/tmp/seatd-transcript-repair-${crypto.randomUUID()}`;
  scratchDirs.push(root);
  const logs = `${fixtureBrainOf(root)}/${AGY_ID}/.system_generated/logs`;
  const checkpoint = wireObject([
    ["step_index", CHECKPOINT_STEP],
    ["type", "CHECKPOINT"],
    ["content", "the whole of agy's"],
    ["truncated_fields", ["content"]],
    ["created_at", at(COMPACTED)],
    ["input_tokens", AGY_INPUT_TOKENS],
    ["cache_read_tokens", AGY_CACHED_TOKENS],
  ]);
  await Bun.write(
    `${logs}/transcript.jsonl`,
    `{"step_index":1,"type":"USER_INPUT"}\n${JSON.stringify(checkpoint)}\n`,
  );
  await Bun.write(
    `${logs}/transcript_full.jsonl`,
    `${JSON.stringify({ ...checkpoint, content: FULL_SUMMARY })}\n`,
  );
  return {
    root,
    transcriptPath: `${root}/projects/-work/claude-1.jsonl`,
    roots: {
      agyState: createTranslatorAgyState(root),
      backupRoot: `${root}/state/transcript-backups`,
    },
  };
}

function uuids(): () => string {
  let next = 0;
  return (): string => {
    next += 1;
    return `new-${next}`;
  };
}

async function linesOf(path: string): Promise<readonly string[]> {
  return (await Bun.file(path).text()).trimEnd().split("\n");
}

const DAMAGED = `${[
  said("a", null, EARLY),
  called("b", "a", MIDWAY, "t1"),
  said("c", "b", AFTER),
  answered("d", "c", LATER, { toolUseId: "t1", content: "", isError: true }),
  said("e", "d", LATEST),
].join("\n")}\n`;

test("a failed backup leaves the original intact; retry mends it with a private, non-clobbering backup", async () => {
  const place = await placeWithAgyCompaction();
  await Bun.write(place.transcriptPath, DAMAGED);

  await Bun.write(`${place.root}/state/transcript-backups`, "a file where the backup folder should be");

  const skipped = await repairTranscriptFile({ ...place, agySessionId: AGY_ID, now: NOW, uuid: uuids() });

  expect(skipped).toStartWith("transcript repair skipped, the file is as it was:");
  expect(skipped).not.toContain("\n");
  expect(await Bun.file(place.transcriptPath).text()).toBe(DAMAGED);
  await Bun.file(`${place.root}/state/transcript-backups`).delete();
  const logged = await repairTranscriptFile({ ...place, agySessionId: AGY_ID, now: NOW, uuid: uuids() });

  const backupPrefix = `${place.roots.backupRoot}/-work/claude-1-${NOW}-`;
  expect(logged).toContain("transcript claude-1: mended");
  expect(logged).toContain(backupPrefix);
  const backupStart = logged?.indexOf(backupPrefix) ?? -1;
  const backup = logged?.slice(backupStart) ?? "";
  expect(backup).toEndWith(".jsonl");
  expect(await Bun.file(backup).text()).toBe(DAMAGED);
  expect((await Bun.file(backup).stat()).mode.toString(OCTAL).slice(-OWNER_ONLY.length)).toBe(OWNER_ONLY);
  const lines = await linesOf(place.transcriptPath);
  expect(uuidsOf(lines)).toEqual(["a", "b", "c", "d", "new-1", "new-2", "e"]);
  expect(lineWithUuid(lines, "new-1")).toMatchObject({
    subtype: "compact_boundary",
    compactMetadata: { preTokens: AGY_INPUT_TOKENS + AGY_CACHED_TOKENS },
  });
  expect(JSON.stringify(contentOf(lineWithUuid(lines, "new-2")))).toContain(FULL_SUMMARY);
  expect(lineWithUuid(lines, "e")).toMatchObject({ parentUuid: "new-2" });
  expect(await Bun.$`ls -A ${place.root}/projects/-work`.text()).toBe("claude-1.jsonl\n");

  // Even if damage recurs in the same millisecond the first private backup must survive.
  await Bun.write(place.transcriptPath, DAMAGED);
  const second = await repairTranscriptFile({ ...place, agySessionId: AGY_ID, now: NOW, uuid: uuids() });
  expect(second).toContain("transcript claude-1: mended");
  expect(second).not.toBe(logged);
  expect(await Bun.file(backup).text()).toBe(DAMAGED);
  const backups = (await Bun.$`ls -A ${place.roots.backupRoot}/-work`.text())
    .trim()
    .split("\n")
    .filter((entry) => entry.length > 0);
  expect(backups).toHaveLength(2);
});

test("a store without a map fills failures only; reopening with the map restores the right compaction once", async () => {
  const place = await placeWithAgyCompaction();
  await Bun.write(place.transcriptPath, DAMAGED);
  const sessionsDir = `${place.root}/sessions`;
  const beforeMap: string[] = [];
  const unmapped = createTranscriptStore(() => place.transcriptPath, {
    roots: place.roots,
    sessionsDir,
    log: (line: string): number => beforeMap.push(line),
  });

  const read = await unmapped.readExisting();

  expect(beforeMap).toEqual([expect.stringContaining("1 empty failed tool results filled")]);
  expect(read).not.toContain(FULL_SUMMARY);

  const mapPath = `${sessionsDir}/acp-map-claude-1.json`;
  await Bun.write(mapPath, JSON.stringify({ agySessionId: AGY_ID, lastSyncedUuid: "c" }));
  const logged: string[] = [];
  const store = createTranscriptStore(() => place.transcriptPath, {
    roots: place.roots,
    sessionsDir,
    log: (line: string): number => logged.push(line),
  });

  const mended = await store.readExisting();
  const again = await store.readExisting();

  expect(logged).toEqual([expect.stringContaining("ended where agy compacted")]);
  const ids = uuidsOf((mended ?? "").trimEnd().split("\n"));
  expect(ids.at(-1)).toBe("e");
  expect(ids.at(-2)).toBeString();
  expect(await Bun.file(mapPath).json()).toMatchObject({ agySessionId: AGY_ID, lastSyncedUuid: ids.at(-2) });
  expect((await Bun.file(mapPath).stat()).mode.toString(OCTAL).slice(-OWNER_ONLY.length)).toBe(OWNER_ONLY);
  expect(mended).toContain(FULL_SUMMARY);
  expect(again).toBe(mended);
  expect(await Bun.file(place.transcriptPath).text()).toBe(mended ?? "");
});

test("without a conversation, only damaged results trigger a write; missing and intact files need no backup", async () => {
  const place = await placeWithAgyCompaction();
  expect(
    await repairTranscriptFile({ ...place, agySessionId: AGY_ID, now: NOW, uuid: uuids() }),
  ).toBeUndefined();
  expect(await Bun.file(place.transcriptPath).exists()).toBe(false);
  await Bun.write(place.transcriptPath, `${[said("a", null, EARLY), said("b", "a", MIDWAY)].join("\n")}\n`);
  const before = await Bun.file(place.transcriptPath).stat();

  const logged = await repairTranscriptFile({ ...place, agySessionId: undefined, now: NOW, uuid: uuids() });

  expect(logged).toBeUndefined();
  expect((await Bun.file(place.transcriptPath).stat()).ino).toBe(before.ino);
  const kept = (await Bun.$`ls -A ${place.root}`.text()).split("\n").filter((name) => name.length > 0);
  expect(kept).not.toContain("state");

  await Bun.write(place.transcriptPath, DAMAGED);
  const filled = await repairTranscriptFile({ ...place, agySessionId: undefined, now: NOW, uuid: uuids() });

  expect(filled).toContain("1 empty failed tool results filled");
  expect(filled).not.toContain("compacted");
  const lines = await linesOf(place.transcriptPath);
  expect(uuidsOf(lines)).toEqual(["a", "b", "c", "d", "e"]);
  expect(resultContentOf(lineWithUuid(lines, "d"))).toBe("Tool failed");
});
