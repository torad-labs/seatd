import type { AcpSessionMapping } from "./acp.types.ts";
import { isJsonRecord, stringField } from "./acp-json.policy.ts";

/*
 * Whether an opening `agy` goes on with the conversation the session map names, or a new one is opened and told what
 * the transcript holds. A seatd that spoke ACP to `agy` handed a new conversation its MCP servers, and `agy` keeps
 * those for the conversation's whole life (seen in agy 1.5.22's own conversation store, December 2026): each is the
 * loopback bridge of the launcher that created the conversation, at a port and with a bearer that died with it. Such
 * a conversation, and one no record says was created without them, goes on in a new conversation, unless its store
 * can be cleaned first. The session map records which it is (`hasPinnedServers`).
 */

/** A session map file's record; none when it names no conversation of `agy`'s. */
function sessionMappingOf(parsed: unknown): AcpSessionMapping | undefined {
  if (!isJsonRecord(parsed)) {
    return undefined;
  }
  const agySessionId = stringField(parsed, "agySessionId");
  if (agySessionId === undefined || agySessionId.length === 0) {
    return undefined;
  }
  const lastSyncedUuid = stringField(parsed, "lastSyncedUuid") ?? null;
  const { hasPinnedServers, pendingHistoryAfter } = parsed;
  const owed = pendingHistoryOf(pendingHistoryAfter);
  if (typeof hasPinnedServers !== "boolean") {
    return { agySessionId, lastSyncedUuid, ...owed };
  }
  return { agySessionId, lastSyncedUuid, hasPinnedServers, ...owed };
}

/**
 * The mapping a write leaves: a write that names the same conversation and says nothing of its servers keeps what
 * the map knew of them, since a conversation's servers are fixed when it is created and a turn's write does not
 * know them.
 */
function mappingAfterWrite(
  previous: AcpSessionMapping | undefined,
  next: AcpSessionMapping,
): AcpSessionMapping {
  if (
    next.hasPinnedServers !== undefined ||
    previous?.agySessionId !== next.agySessionId ||
    previous.hasPinnedServers === undefined
  ) {
    return next;
  }
  return { ...next, hasPinnedServers: previous.hasPinnedServers };
}

function pendingHistoryOf(pendingHistoryAfter: unknown): Pick<AcpSessionMapping, "pendingHistoryAfter"> {
  if (pendingHistoryAfter === null || typeof pendingHistoryAfter === "string") {
    return { pendingHistoryAfter };
  }
  return {};
}

export { mappingAfterWrite, pendingHistoryOf, sessionMappingOf };
