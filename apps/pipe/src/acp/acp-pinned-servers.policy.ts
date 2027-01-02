import type { AcpSessionMapping } from "./acp.types.ts";
import { isJsonRecord, stringField } from "./acp-json.policy.ts";

/*
 * Whether an opening `agy` goes on with the conversation the session map names, or a new one is opened and told what
 * the transcript holds. A seatd that spoke ACP to `agy` handed a new conversation its MCP servers, and `agy` keeps
 * those for the conversation's whole life (seen in agy 1.5.22's own conversation store, December 2026): each is the
 * loopback bridge of the launcher that created the conversation, at a port and with a bearer that died with it. Such
 * a conversation, and one no record says was created without them, goes on in a new conversation, unless its store
 * can be cleaned first (`agy-pinned-servers.sqlite.ts`). The session map records which it is (`hasPinnedServers`).
 */

interface AgyResume {
  /** The conversation `agy` is asked to resume; none when a new one is opened. */
  readonly agySessionId: string | undefined;
  /** Where the map says `agy` stands in the Claude transcript; only for the conversation it is asked to resume. */
  readonly lastSyncedUuid: string | null | undefined;
  /** Why the conversation the map names is not asked for, for the log; none when it is, or there was none. */
  readonly why: string | undefined;
}

const NO_RESUME: AgyResume = { agySessionId: undefined, lastSyncedUuid: undefined, why: undefined };

function handedOver(why: string): AgyResume {
  return { agySessionId: undefined, lastSyncedUuid: undefined, why };
}

/** What an open of `resumeId` does with the conversation `mapped` names. */
function agyResumeOf(resumeId: string | undefined, mapped: AcpSessionMapping | undefined): AgyResume {
  if (resumeId === undefined) {
    return NO_RESUME;
  }
  const agySessionId = mapped?.agySessionId ?? resumeId;
  if (mapped?.hasPinnedServers === false) {
    return { agySessionId, lastSyncedUuid: deliveredThrough(mapped), why: undefined };
  }
  if (mapped?.hasPinnedServers === true) {
    return handedOver(
      `its conversation ${agySessionId} holds MCP servers from the launcher that created it, which this one cannot replace`,
    );
  }
  return handedOver(
    `no record says its conversation ${agySessionId} was created without MCP servers, which this launcher could not replace`,
  );
}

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

function deliveredThrough(mapped: AcpSessionMapping | undefined): string | null | undefined {
  if (mapped?.pendingHistoryAfter !== undefined) {
    return mapped.pendingHistoryAfter;
  }
  return mapped?.lastSyncedUuid;
}

export type { AgyResume };
export { agyResumeOf, deliveredThrough, mappingAfterWrite, pendingHistoryOf, sessionMappingOf };
