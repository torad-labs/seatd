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
import { createTranscriptStore } from "./acp-files.adapter.ts";
import { wireObject } from "./acp-json.policy.ts";
import { repairTranscriptFile, type TranscriptRepairRoots } from "./acp-transcript-repair.adapter.ts";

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
      agyState: createTranslatorAgyState(root, "session"),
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

test("a damaged transcript is mended in place and its original kept, private, under the state folder", async () => {
  const place = await placeWithAgyCompaction();
  await Bun.write(place.transcriptPath, DAMAGED);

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
});

test("a transcript store's first read mends the transcript from the agy conversation its session map names", async () => {
  const place = await placeWithAgyCompaction();
  await Bun.write(place.transcriptPath, DAMAGED);
  const sessionsDir = `${place.root}/sessions`;
  await Bun.write(`${sessionsDir}/acp-map-claude-1.json`, JSON.stringify({ agySessionId: AGY_ID }));
  const logged: string[] = [];
  const store = createTranscriptStore(place.transcriptPath, {
    roots: place.roots,
    sessionsDir,
    log: (line: string): number => logged.push(line),
  });

  const mended = await store.readExisting();
  const again = await store.readExisting();

  expect(logged).toEqual([expect.stringContaining("ended where agy compacted")]);
  expect(uuidsOf((mended ?? "").trimEnd().split("\n"))).toContain("e");
  expect(mended).toContain(FULL_SUMMARY);
  expect(again).toBe(mended);
  expect(await Bun.file(place.transcriptPath).text()).toBe(mended ?? "");
});

test("with no session map the store looks for the agy conversation of the session's own id", async () => {
  const place = await placeWithAgyCompaction();
  await Bun.write(place.transcriptPath, DAMAGED);
  const logged: string[] = [];
  const store = createTranscriptStore(place.transcriptPath, {
    roots: place.roots,
    sessionsDir: `${place.root}/sessions`,
    log: (line: string): number => logged.push(line),
  });

  const read = await store.readExisting();

  expect(logged).toEqual([expect.stringContaining("1 empty failed tool results filled")]);
  expect(read).not.toContain(FULL_SUMMARY);
});

test("without an agy conversation only the empty failed results are filled, as for a Codex transcript", async () => {
  const place = await placeWithAgyCompaction();
  await Bun.write(place.transcriptPath, DAMAGED);

  const logged = await repairTranscriptFile({ ...place, agySessionId: undefined, now: NOW, uuid: uuids() });

  expect(logged).toContain("1 empty failed tool results filled");
  expect(logged).not.toContain("compacted");
  const lines = await linesOf(place.transcriptPath);
  expect(uuidsOf(lines)).toEqual(["a", "b", "c", "d", "e"]);
  expect(resultContentOf(lineWithUuid(lines, "d"))).toBe("Tool failed");
});

test("a transcript that needs nothing is not written and no copy is made", async () => {
  const place = await placeWithAgyCompaction();
  await Bun.write(place.transcriptPath, `${[said("a", null, EARLY), said("b", "a", MIDWAY)].join("\n")}\n`);
  const before = await Bun.file(place.transcriptPath).stat();

  const logged = await repairTranscriptFile({ ...place, agySessionId: undefined, now: NOW, uuid: uuids() });

  expect(logged).toBeUndefined();
  expect((await Bun.file(place.transcriptPath).stat()).ino).toBe(before.ino);
  const kept = (await Bun.$`ls -A ${place.root}`.text()).split("\n").filter((name) => name.length > 0);
  expect(kept).not.toContain("state");
});

test("a copy that cannot be written leaves the transcript as it was and says so in one line", async () => {
  const place = await placeWithAgyCompaction();
  await Bun.write(place.transcriptPath, DAMAGED);
  await Bun.write(`${place.root}/state/transcript-backups`, "a file where the backup folder should be");

  const logged = await repairTranscriptFile({ ...place, agySessionId: AGY_ID, now: NOW, uuid: uuids() });

  expect(logged).toStartWith("transcript repair skipped, the file is as it was:");
  expect(logged).not.toContain("\n");
  expect(await Bun.file(place.transcriptPath).text()).toBe(DAMAGED);
});

test("a missing transcript is nothing to do", async () => {
  const place = await placeWithAgyCompaction();

  expect(
    await repairTranscriptFile({ ...place, agySessionId: AGY_ID, now: NOW, uuid: uuids() }),
  ).toBeUndefined();
});

test("two repairs in the same millisecond create distinct backups and atomically update the session map", async () => {
  const place = await placeWithAgyCompaction();
  await Bun.write(place.transcriptPath, DAMAGED);
  const first = await repairTranscriptFile({ ...place, agySessionId: AGY_ID, now: NOW, uuid: uuids() });
  await Bun.write(place.transcriptPath, DAMAGED);
  const second = await repairTranscriptFile({ ...place, agySessionId: AGY_ID, now: NOW, uuid: uuids() });

  expect(first).toContain("transcript claude-1: mended");
  expect(second).toContain("transcript claude-1: mended");
  expect(first).not.toBe(second);
  const backups = (await Bun.$`ls -A ${place.roots.backupRoot}/-work`.text())
    .trim()
    .split("\n")
    .filter((entry) => entry.length > 0);
  expect(backups).toHaveLength(2);

  await Bun.write(place.transcriptPath, DAMAGED);
  const sessionsDir = `${place.root}/sessions`;
  const mapPath = `${sessionsDir}/acp-map-claude-1.json`;
  await Bun.write(mapPath, JSON.stringify({ agySessionId: AGY_ID, lastSyncedUuid: "c" }));
  const store = createTranscriptStore(place.transcriptPath, {
    roots: place.roots,
    sessionsDir,
    log: (): void => undefined,
  });
  await store.readExisting();
  expect((await Bun.file(mapPath).stat()).mode.toString(OCTAL).slice(-OWNER_ONLY.length)).toBe(OWNER_ONLY);
  const updatedMap: unknown = await Bun.file(mapPath).json();
  expect(updatedMap).toMatchObject({ agySessionId: AGY_ID, lastSyncedUuid: expect.any(String) });
});
