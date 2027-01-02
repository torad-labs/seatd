import { expect, test } from "bun:test";
import type { AcpSessionMapping } from "./acp.types.ts";
import { mappingAfterWrite, sessionMappingOf } from "./acp-pinned-servers.policy.ts";

/*
 * Which `agy` conversation an open resumes: the one the session map names, unless `agy` would call the servers it
 * was created with at the dead address of the launcher that created it, which this launcher cannot replace.
 */

const PINNED: AcpSessionMapping = { agySessionId: "agy-1", lastSyncedUuid: "u-1", hasPinnedServers: true };
const UNPINNED: AcpSessionMapping = { agySessionId: "agy-1", lastSyncedUuid: "u-1", hasPinnedServers: false };
const UNRECORDED: AcpSessionMapping = { agySessionId: "agy-1", lastSyncedUuid: "u-1" };

test("map records require an id but do not invent a pinned-server status for older records", () => {
  const older = { agySessionId: "agy-1", lastSyncedUuid: null };
  expect(sessionMappingOf(PINNED)).toEqual(PINNED);
  expect(sessionMappingOf(older)).toEqual(older);
  expect(sessionMappingOf({ lastSyncedUuid: "u-1" })).toBeUndefined();
});

test("only a turn write for the same conversation inherits its server status", () => {
  const next = { agySessionId: "agy-2", lastSyncedUuid: "u-2" };
  const first = mappingAfterWrite(undefined, UNRECORDED);
  expect(first).toEqual(UNRECORDED);
  const pinned = mappingAfterWrite(first, PINNED);
  expect(pinned).toEqual(PINNED);
  expect(mappingAfterWrite(pinned, UNRECORDED)).toEqual(PINNED);
  expect(mappingAfterWrite(pinned, UNPINNED)).toEqual(UNPINNED);
  expect(mappingAfterWrite(pinned, next)).toEqual(next);
});
