import type { AcpAnswer, ParsedMcpServers, SdkMcpManifest } from "./acp.types.ts";
import { mcpFolderNamesOf, registerMcpServers, sessionBriefTextOf } from "./acp-delivery.service.ts";
import { unwaitedWatchOf } from "./acp-mcp-status.policy.ts";
import type { McpWatch } from "./acp-mcp-status.types.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { resumeWithBrief } from "./acp-open-handshake.service.ts";
import { resolveAcpServers } from "./acp-session-bridge.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";

/*
 * Gives a live `agy` the session's MCP servers as they now are: registers them (in its MCP folder, or over ACP for
 * an agent without one) and resumes the session with the brief those servers make. A change `agy` refuses is undone.
 */

function restoreManifests(
  target: Map<string, SdkMcpManifest>,
  snapshot: ReadonlyMap<string, SdkMcpManifest>,
): void {
  target.clear();
  for (const [name, manifest] of snapshot.entries()) {
    target.set(name, manifest);
  }
}

/**
 * How a server added to a live session is watched. Sent over ACP, `agy` connects it at once. Registered in its MCP
 * folder, `agy` connects it when its next turn starts, so it is pending until then (`prepareTurnDelivery`). Left out
 * of the folder because `agy`'s own config names it, it is watched as `agy`'s own are, from the process's start.
 */
function watchOfAdded(
  state: AcpSessionState,
  added: { readonly at: number; readonly isInFolder: boolean; readonly ownWatch: McpWatch },
): McpWatch {
  if (state.deps.agyRegistration === undefined) {
    return unwaitedWatchOf(added.at);
  }
  if (!added.isInFolder) {
    return added.ownWatch;
  }
  return { since: added.at, settledAt: Number.POSITIVE_INFINITY };
}

async function refreshMcpOnResume(
  state: AcpSessionState,
  live: LiveSession,
  parsed: ParsedMcpServers,
): Promise<AcpAnswer["kind"]> {
  const previousManifests = new Map(state.sdkManifests);
  const previousTargets = state.externalHttpTargets;
  const previousServers = state.handedServers;
  state.previousExternalHttpTargets = previousTargets;
  state.previousSdkManifests = previousManifests;
  let isApplied = false;
  try {
    const servers = await resolveAcpServers(state, parsed);
    const overAcp = registerMcpServers(state, servers);
    const at = state.deps.now();
    let brief: string | undefined;
    if (live.hasNativeSystemPromptAppend) {
      brief = sessionBriefTextOf(state, parsed);
    }
    // Every resume carries the brief: one that carried none would clear it.
    const updated = await resumeWithBrief(live.connection, {
      sessionId: live.acpSessionId,
      cwd: state.deps.cwd,
      mcpServers: overAcp,
      brief,
    });
    if (updated.kind === "result") {
      isApplied = true;
      state.handedServers = servers;
      live.brief.sent = brief;
      // A same-process resume keeps existing connections; a new server, or a new HTTP route, has to connect.
      const inFolder = new Set(mcpFolderNamesOf(state, servers));
      for (const { name } of servers) {
        if (
          !live.mcpWatches.has(name) ||
          previousTargets?.get(name) !== state.externalHttpTargets?.get(name)
        ) {
          const isInFolder = inFolder.has(name);
          live.mcpWatches.set(name, watchOfAdded(state, { at, isInFolder, ownWatch: live.ownMcpWatch }));
        }
      }
    }
    return updated.kind;
  } finally {
    if (!isApplied) {
      restoreManifests(state.sdkManifests, previousManifests);
      state.externalHttpTargets = previousTargets;
    }
    state.previousExternalHttpTargets = undefined;
    state.previousSdkManifests = undefined;
    state.bridge?.retainExternalHttp?.(
      new Set(Array.from(state.externalHttpTargets?.values() ?? [], ({ target }) => target)),
    );
    if (!isApplied) {
      registerMcpServers(state, previousServers);
    }
  }
}

export { refreshMcpOnResume };
