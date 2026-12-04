import type { AcpSessionMapping } from "./acp.types.ts";
import { isJsonRecord, stringField } from "./acp-json.policy.ts";

/*
 * Whether an opening `agy` resumes the conversation the session map names, or a new one is opened and handed the
 * transcript. `agy` keeps the MCP servers a conversation was handed at `session/new` for the conversation's whole
 * life, across processes: a `session/resume` that names a server stands in for it in that process, and one that names
 * none leaves the old entry standing (seen in agy 1.5.22's own conversation store, December 2026). A server handed
 * over ACP is the loopback bridge of the launcher that created the conversation, at a port and with a bearer that
 * die with it. With an MCP folder, a resume names no server, so a conversation created holding them would call
 * every such server at its creator's dead address; it, and one no record says was created without them, goes on in
 * a new conversation instead. The session map records which a conversation is (`hasPinnedServers`).
 *
 * This is the one place that decides; a way to keep such a conversation's own context would be tried before it.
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

/** What an open of `resumeId` does with the conversation `mapped` names, given how the servers reach `agy`. */
function agyResumeOf(
  resumeId: string | undefined,
  options: { readonly mapped: AcpSessionMapping | undefined; readonly hasMcpFolder: boolean },
): AgyResume {
  if (resumeId === undefined) {
    return NO_RESUME;
  }
  const { mapped } = options;
  const agySessionId = mapped?.agySessionId ?? resumeId;
  // Without a folder every resume names the session's servers, which stand in for whatever the conversation holds.
  if (!options.hasMcpFolder || mapped?.hasPinnedServers === false) {
    return { agySessionId, lastSyncedUuid: mapped?.lastSyncedUuid, why: undefined };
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
  const { hasPinnedServers } = parsed;
  if (typeof hasPinnedServers !== "boolean") {
    return { agySessionId, lastSyncedUuid };
  }
  return { agySessionId, lastSyncedUuid, hasPinnedServers };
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

export type { AgyResume };
export { agyResumeOf, mappingAfterWrite, sessionMappingOf };
