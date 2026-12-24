import { expect, test } from "bun:test";
import type { AcpSessionMapping } from "./acp.types.ts";
import { agyResumeOf, mappingAfterWrite, sessionMappingOf } from "./acp-pinned-servers.policy.ts";

/*
 * Which `agy` conversation an open resumes: the one the session map names, unless `agy` would call the servers it
 * was created with at the dead address of the launcher that created it, which this launcher cannot replace. Each row
 * is a case.
 */

const PINNED: AcpSessionMapping = { agySessionId: "agy-1", lastSyncedUuid: "u-1", hasPinnedServers: true };
const UNPINNED: AcpSessionMapping = { agySessionId: "agy-1", lastSyncedUuid: "u-1", hasPinnedServers: false };
const UNRECORDED: AcpSessionMapping = { agySessionId: "agy-1", lastSyncedUuid: "u-1" };

test.each([
  ["no resume asked opens a new conversation", { resumeId: undefined, mapped: PINNED }, false],
  ["one created holding servers is not resumed", { resumeId: "claude-1", mapped: PINNED }, false],
  ["one created without servers is resumed", { resumeId: "claude-1", mapped: UNPINNED }, true],
  ["one no record speaks for is not resumed", { resumeId: "claude-1", mapped: UNRECORDED }, false],
  ["an id no map names is not resumed", { resumeId: "claude-1", mapped: undefined }, false],
] as const)("%s", (_case, row, isResumed) => {
  expect(agyResumeOf(row.resumeId, row.mapped).agySessionId !== undefined).toBe(isResumed);
});

test("a conversation not resumed says why, and leaves no place in a transcript it was never given", () => {
  const resume = agyResumeOf("claude-1", PINNED);
  expect(resume.why).toContain("agy-1 holds MCP servers from the launcher that created it");
  expect(resume.lastSyncedUuid).toBeUndefined();
});

test("a resume asks for agy's own id from the map, with its place in the transcript", () => {
  expect(agyResumeOf("claude-1", UNPINNED)).toEqual({
    agySessionId: "agy-1",
    lastSyncedUuid: "u-1",
    why: undefined,
  });
});

test.each([
  ["a record written by this build keeps what it says of the servers", PINNED, PINNED],
  [
    "a record from before it says nothing of them",
    { agySessionId: "agy-1", lastSyncedUuid: null },
    { agySessionId: "agy-1", lastSyncedUuid: null },
  ],
  ["a record that names no conversation is none", { lastSyncedUuid: "u-1" }, undefined],
] as const)("%s", (_case, parsed, mapping) => {
  expect(sessionMappingOf(parsed)).toEqual(mapping);
});

test.each([
  ["a turn's write keeps what the map knew of the same conversation", PINNED, UNRECORDED, PINNED],
  ["a write that says what the servers are stands", PINNED, UNPINNED, UNPINNED],
  [
    "a write naming another conversation drops what the map knew of the old one",
    PINNED,
    { agySessionId: "agy-2", lastSyncedUuid: "u-2" },
    { agySessionId: "agy-2", lastSyncedUuid: "u-2" },
  ],
  ["with nothing known before, the write stands", undefined, UNRECORDED, UNRECORDED],
] as const)("%s", (_case, previous, next, kept) => {
  expect(mappingAfterWrite(previous, next)).toEqual(kept);
});
