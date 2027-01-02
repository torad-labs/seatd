import { afterAll, expect, test } from "bun:test";
import { createTranslatorAgyState } from "./acp-agy-state.adapter.ts";
import { createContextBaselineStore } from "./acp-context.adapter.ts";
import { createSessionMapStore } from "./acp-files.adapter.ts";
import { createSessionRecordStore } from "./acp-session-record.adapter.ts";
import { createTranscriptStore } from "./acp-transcript-store.adapter.ts";

/*
 * Integration tests for file-store resilience: transcript append retry/rejection/chain isolation,
 * atomic private writes with per-sessionId serialization, and error-safe record removal.
 */

const OCTAL = 8;
const OWNER_ONLY = "600";
const BASELINE_TOKENS = 12_345;
const scratchDirs: string[] = [];

afterAll(async () => {
  await Promise.all(scratchDirs.splice(0).map((dir) => Bun.$`rm -rf ${dir}`.quiet()));
});

function tempRoot(tag: string): string {
  const dir = `/tmp/seatd-files-resilience-${tag}-${crypto.randomUUID()}`;
  scratchDirs.push(dir);
  return dir;
}

test("a permanent append failure doesn't poison the next queued line or its transient retry", async () => {
  const root = tempRoot("append");
  const path = `${root}/session.jsonl`;
  const logs: string[] = [];
  const faults = [
    Object.assign(new Error("permission denied"), { code: "EACCES" }),
    Object.assign(new Error("file busy"), { code: "EBUSY" }),
  ];
  const written: string[] = [];
  const store = createTranscriptStore(
    () => path,
    {
      roots: { agyState: createTranslatorAgyState(root), backupRoot: undefined },
      sessionsDir: undefined,
      log: (line: string): void => {
        logs.push(line);
      },
    },
    {
      appendText: (_filePath: string, text: string): void => {
        const fault = faults.shift();
        if (fault !== undefined) {
          throw fault;
        }
        written.push(text);
      },
    },
  );

  expect(await store.readExisting()).toBeUndefined();
  const denied = store.appendLine('{"first":1}');
  const queued = store.appendLine('{"second":2}');
  await expect(denied).rejects.toThrow("permission denied");
  await queued;
  expect(written).toEqual(['{"second":2}\n']);
  expect(logs).toEqual([expect.stringContaining("permission denied")]);
});

test("sessionMap.write creates private 0600 files atomically and serializes concurrent writes per sessionId", async () => {
  const root = tempRoot("map");
  const sessionsDir = `${root}/nested/sessions`;
  const store = createSessionMapStore(sessionsDir);

  await Promise.all([
    store.write("sess-1", { agySessionId: "agy-1", lastSyncedUuid: "u-1" }),
    store.write("sess-1", { agySessionId: "agy-1", lastSyncedUuid: "u-2" }),
    store.write("sess-1", { agySessionId: "agy-1", lastSyncedUuid: "u-3" }),
  ]);

  const mapPath = `${sessionsDir}/acp-map-sess-1.json`;
  expect((await Bun.file(mapPath).stat()).mode.toString(OCTAL).slice(-OWNER_ONLY.length)).toBe(OWNER_ONLY);
  expect(await store.read("sess-1")).toEqual({ agySessionId: "agy-1", lastSyncedUuid: "u-3" });
});

test("contextBaseline.write creates missing parent dirs and writes private 0600 files atomically", async () => {
  const root = tempRoot("ctx");
  const sessionsDir = `${root}/nested/sessions`;
  const store = createContextBaselineStore(sessionsDir);

  await store.write("agy-ctx-1", BASELINE_TOKENS);

  const filePath = `${sessionsDir}/acp-context-agy-ctx-1.json`;
  expect((await Bun.file(filePath).stat()).mode.toString(OCTAL).slice(-OWNER_ONLY.length)).toBe(OWNER_ONLY);
  expect(await store.read("agy-ctx-1")).toBe(BASELINE_TOKENS);
});

test("sessionRecord.remove resolves cleanly on ENOENT and unexpected unlink targets without throwing", async () => {
  const root = tempRoot("record");
  await Bun.$`mkdir -p ${root}/dir-not-file`.quiet();
  const missingRecord = createSessionRecordStore({
    path: `${root}/missing.json`,
    cwd: root,
    version: "1.0.0",
    hostSessionId: undefined,
    canNamePeerSocket: false,
  });
  await expect(missingRecord.remove()).resolves.toBeUndefined();

  const dirRecord = createSessionRecordStore({
    path: `${root}/dir-not-file`,
    cwd: root,
    version: "1.0.0",
    hostSessionId: undefined,
    canNamePeerSocket: false,
  });
  await expect(dirRecord.remove()).resolves.toBeUndefined();
});
