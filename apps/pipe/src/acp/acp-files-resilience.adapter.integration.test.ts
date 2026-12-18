import { afterAll, expect, test } from "bun:test";
import { createTranslatorAgyState } from "./acp-agy-state.adapter.ts";
import { createContextBaselineStore } from "./acp-context.adapter.ts";
import { createSessionMapStore, createTranscriptStore } from "./acp-files.adapter.ts";
import { agyEdgesOf } from "./acp-process.adapter.ts";
import { createSessionRecordStore } from "./acp-session-record.adapter.ts";

/*
 * Integration tests for file-store resilience in `acp-files.adapter.ts`, `acp-context.adapter.ts`,
 * `acp-session-record.adapter.ts`, and `acp-process.adapter.ts`: transcript append retry/rejection/chain
 * isolation, atomic private writes with per-sessionId serialization, error-safe record removal, and
 * disabling `readAgyCatalog` when `--agy-reads=off`.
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

test("appendLine retries transient EBUSY once and succeeds", async () => {
  const root = tempRoot("retry");
  const path = `${root}/session.jsonl`;
  const logs: string[] = [];
  let attempts = 0;
  const written: string[] = [];
  const store = createTranscriptStore(
    path,
    {
      roots: { agyState: createTranslatorAgyState(root, "off"), backupRoot: undefined },
      sessionsDir: undefined,
      log: (line: string): void => {
        logs.push(line);
      },
    },
    {
      appendText: (_filePath: string, text: string): void => {
        attempts += 1;
        if (attempts === 1) {
          throw Object.assign(new Error("file busy"), { code: "EBUSY" });
        }
        written.push(text);
      },
    },
  );

  await store.appendLine('{"type":"user"}');

  expect(attempts).toBe(2);
  expect(written).toEqual(['{"type":"user"}\n']);
  expect(logs).toEqual([]);
});

test("appendLine rejects and logs non-required write errors without poisoning subsequent writes", async () => {
  const root = tempRoot("reject");
  const path = `${root}/session.jsonl`;
  const logs: string[] = [];
  let shouldFail = true;
  const written: string[] = [];
  const store = createTranscriptStore(
    path,
    {
      roots: { agyState: createTranslatorAgyState(root, "off"), backupRoot: undefined },
      sessionsDir: undefined,
      log: (line: string): void => {
        logs.push(line);
      },
    },
    {
      appendText: (_filePath: string, text: string): void => {
        if (shouldFail) {
          shouldFail = false;
          throw Object.assign(new Error("permission denied"), { code: "EACCES" });
        }
        written.push(text);
      },
    },
  );

  // Awaited plainly, not through `.rejects`, which can leave an exited child unreaped (oven-sh/bun#45365).
  const failure = await store.appendLine('{"first":1}').then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(Error);
  expect(failure).toMatchObject({ message: expect.stringContaining("permission denied") });
  expect(logs.some((line) => line.includes("permission denied"))).toBe(true);

  await store.appendLine('{"second":2}');
  expect(written).toEqual(['{"second":2}\n']);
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

test("agyEdgesOf omits readAgyCatalog when --agy-reads=off and wires it when readable", () => {
  const root = tempRoot("edges");
  const offEdges = agyEdgesOf({
    cwd: root,
    agy: createTranslatorAgyState(root, "off"),
    configDir: undefined,
  });
  expect(offEdges.readAgyCatalog).toBeUndefined();

  const onEdges = agyEdgesOf({
    cwd: root,
    agy: createTranslatorAgyState(root, "session"),
    configDir: undefined,
  });
  expect(typeof onEdges.readAgyCatalog).toBe("function");
});
