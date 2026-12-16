import type { AcpSessionDeps, AgyRoster } from "./acp.types.ts";
import { unwaitedWatchOf, watchesOf } from "./acp-mcp-status.policy.ts";
import type { McpWatch } from "./acp-mcp-status.types.ts";
import type { Handshaken } from "./acp-open.types.ts";
import { type McpFolderSettled, settleMcpFolder } from "./acp-open-gate.service.ts";
import { applyInitialConfig } from "./acp-open-handshake.service.ts";

/*
 * What an open does between `agy`'s handshake and the live session (`acp-open.service.ts`): the session's model,
 * effort and mode, the connecting of the MCP folder's servers, and how each server is watched from here.
 */

/** The effort an open asks `agy` for: the session's, or the launch's, and none for a session that holds none. */
function effortAtOpen(
  deps: AcpSessionDeps,
  sessionOptions: Handshaken["sessionOptions"],
): string | undefined {
  if (sessionOptions.hasNoEffort === true) {
    return undefined;
  }
  return sessionOptions.currentEffort ?? deps.launch.effort;
}

/** The MCP folder settled, and what `agy` said when it opened without taking the effort asked for. */
type ConfiguredAndSettled = McpFolderSettled & { readonly effortRefusal: string | undefined };

/**
 * Applies the session's model, effort and mode, then has `agy` connect the servers of its MCP folder; none when
 * `agy` ended on the way.
 */
async function configureAndSettle(
  deps: AcpSessionDeps,
  options: Handshaken,
  chosen: { readonly roster: AgyRoster; readonly model: string | undefined },
): Promise<ConfiguredAndSettled | { readonly reason: string } | undefined> {
  const { sessionOptions } = options;
  const configured = await applyInitialConfig(options.connection, {
    acpSessionId: options.acpSessionId,
    roster: chosen.roster,
    deps,
    model: chosen.model,
    effort: effortAtOpen(deps, sessionOptions),
    permissionMode: sessionOptions.permissionMode,
  });
  if (configured.kind === "refused") {
    return configured;
  }
  if (configured.kind === "ended") {
    return undefined;
  }
  const settled = await settleMcpFolder(deps, {
    connection: options.connection,
    acpSessionId: options.acpSessionId,
    serverNames: sessionOptions.mcpFolderServers,
    mcp: sessionOptions.mcp,
    since: options.opened.since,
    acpServers: sessionOptions.acpServers,
    sentBrief: options.sentBrief,
    hasNativeAppend: options.hasNativeSystemPromptAppend,
    brief: () => sessionOptions.brief(),
  });
  if (settled.isEnded) {
    return undefined;
  }
  return { ...settled, effortRefusal: configured.effortRefusal };
}

/**
 * How each server is watched from this open: one handed to this `agy` from when it was handed over, settled now that
 * the open waited for it; one left out of the MCP folder because `agy`'s own config names it, as `agy`'s own are,
 * from the process's start.
 */
function watchesAtOpen(
  deps: AcpSessionDeps,
  options: Handshaken,
): { readonly mcpWatches: Map<string, McpWatch>; readonly ownMcpWatch: McpWatch } {
  const { sessionOptions, opened } = options;
  const ownMcpWatch = unwaitedWatchOf(opened.agyStartedAt);
  const mcpWatches = watchesOf(sessionOptions.serverNames, { since: opened.since, settledAt: deps.now() });
  if (deps.agyRegistration !== undefined) {
    const inFolder = new Set(sessionOptions.mcpFolderServers);
    for (const name of sessionOptions.serverNames) {
      if (!inFolder.has(name)) {
        mcpWatches.set(name, ownMcpWatch);
      }
    }
  }
  return { mcpWatches, ownMcpWatch };
}

export { configureAndSettle, watchesAtOpen };
