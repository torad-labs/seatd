import type { AcpMcpServer, JsonRecord, ParsedMcpServers, SdkMcpManifest } from "./acp.types.ts";
import { agyServerNameOf } from "./acp-agy-registration.policy.ts";
import { type BriefServer, sessionBriefOf, toolRecordsOf } from "./acp-brief.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import { stringField } from "./acp-json.policy.ts";
import { offServerNamesOf } from "./acp-mcp.policy.ts";
import { unwaitedWatchOf } from "./acp-mcp-status.policy.ts";
import { claudeMemorySectionOf } from "./acp-memory.policy.ts";
import { briefModelIdsOf } from "./acp-model-ids.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { OWNED_SCHEDULE_SERVER, ownedScheduleManifest } from "./acp-owned-schedule-mcp.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";

/*
 * How what Claude Desktop gives a session reaches `agy`, in one place. A Claude session is given Desktop's system
 * prompt, every tool with its whole description and schema, and each MCP server's instructions; this gives `agy` the
 * same, by two roads that hold all of it and cut none:
 *
 * - what `agy` is told, the session brief (`acp-brief.policy.ts`), is given as system messages, and again wherever
 *   it changed or `agy` compacted it away (`AgyConnection.instruct`);
 * - how `agy` calls tools: it reads the session's servers from its MCP folder (`acp-agy-registration.policy.ts`),
 *   where every tool stays callable.
 *
 * The bridge answers for each server with what Desktop said of it, unchanged (`acp-mcp-bridge-manifest.policy.ts`).
 */

const NO_GATEWAY = { kind: "none", reason: "no gateway on this machine is configured" } as const;

/** Whether `agy`'s own config has an enabled server under the name `serverName` is registered by. */
function isAgentsOwn(state: AcpSessionState, serverName: string): boolean {
  const registered = agyServerNameOf(serverName);
  return state.ownMcpServers.some(
    (own) => !own.isDisabled && (own.name === serverName || own.name === registered),
  );
}

/**
 * The servers that go in the agent's MCP folder: all of them, but one `agy`'s own config already names. That server
 * is `agy`'s own, connected from its start, and a second entry under its name is not one `agy` was seen to take: of
 * four such names two were never asked for on the loopback (agy 1.5.22, December 2026).
 */
function folderServersOf(state: AcpSessionState, servers: readonly AcpMcpServer[]): readonly AcpMcpServer[] {
  return servers.filter((server) => !isAgentsOwn(state, server.name));
}

/**
 * Registers `servers` in the MCP folder `agy` reads. A folder that cannot be written throws, so the open or the
 * server change it was for fails with that reason in front of the person: a session that went on would tell its agent
 * of tools it cannot call.
 */
function registerMcpServers(state: AcpSessionState, servers: readonly AcpMcpServer[]): void {
  state.deps.agyRegistration.write(folderServersOf(state, servers));
}

/** The names registered in the agent's MCP folder among `servers`. */
function mcpFolderNamesOf(state: AcpSessionState, servers: readonly AcpMcpServer[]): readonly string[] {
  return folderServersOf(state, servers).map((server) => server.name);
}

/** The model ids for the brief: Desktop's own, else the gateway's, asked again at each open while it gives none. */
async function ensureModelIds(state: AcpSessionState): Promise<void> {
  if (state.modelIds !== undefined && state.modelIds.kind !== "none") {
    return;
  }
  const desktopIds = state.deps.desktopModelIds ?? [];
  if (desktopIds.length > 0 || state.deps.readGatewayModels === undefined) {
    state.modelIds = briefModelIdsOf(desktopIds, NO_GATEWAY);
    return;
  }
  try {
    state.modelIds = briefModelIdsOf(desktopIds, await state.deps.readGatewayModels());
  } catch (error: unknown) {
    state.deps.log(`seatd-pipe: could not list gateway models: ${describeError(error)}`);
    state.modelIds = briefModelIdsOf(desktopIds, { kind: "none", reason: "the gateway could not be asked" });
  }
}

function manifestOf(state: AcpSessionState, name: string): SdkMcpManifest | undefined {
  if (name === OWNED_SCHEDULE_SERVER && state.ownedSchedules !== undefined) {
    return ownedScheduleManifest;
  }
  return state.sdkManifests.get(name);
}

/** What the session knows a server said of itself: Desktop's manifest, else what the loopback served this `agy`. */
function briefServerOf(state: AcpSessionState, name: string): BriefServer {
  const manifest = manifestOf(state, name);
  let initialized: JsonRecord | undefined = manifest?.initializeResult ?? state.relayedInitializes.get(name);
  let listed: JsonRecord | undefined =
    manifest?.toolsListResult ?? state.relayedListings.get(name)?.toolsListResult;
  const route = state.externalHttpTargets?.get(name);
  if (route !== undefined) {
    const description = state.bridge?.externalDescriptionOf?.(route.target);
    initialized = description?.initializeResult;
    listed = description?.toolsListResult;
  }
  return {
    name: agyServerNameOf(name),
    instructions: stringField(initialized, "instructions"),
    tools: toolRecordsOf(listed),
    isAgentsOwn: isAgentsOwn(state, name),
  };
}

/** The session's brief as it is now, for the servers `parsed` names. */
function sessionBriefTextOf(state: AcpSessionState, parsed: ParsedMcpServers): string | undefined {
  const offServerNames = offServerNamesOf(parsed, state.mcpShare);
  const off = new Set(offServerNames);
  const names = parsed.allNames.filter((name) => !off.has(name));
  if (state.ownedSchedules !== undefined && !names.includes(OWNED_SCHEDULE_SERVER)) {
    names.push(OWNED_SCHEDULE_SERVER);
  }
  return sessionBriefOf({
    desktopPrompt: state.desktopPrompt,
    servers: names.map((name) => briefServerOf(state, name)),
    offServerNames,
    models: state.modelIds ?? briefModelIdsOf([], NO_GATEWAY),
    memory: claudeMemorySectionOf(state.context.claudeMemory),
    skillIndex: state.discovered?.index,
  });
}

/**
 * Before a turn's prompt goes: `agy` is given the brief as it is now, and the servers it was waiting for a turn to
 * connect (those added to its MCP folder since its last one) have the usual grace from now.
 */
function prepareTurnDelivery(state: AcpSessionState, live: LiveSession): void {
  const { settledAt } = unwaitedWatchOf(state.deps.now());
  for (const [name, watch] of live.mcpWatches) {
    if (watch.settledAt === Number.POSITIVE_INFINITY && watch.isNativeReconnect !== true) {
      live.mcpWatches.set(name, { since: watch.since, settledAt });
    }
  }
  live.connection.instruct(sessionBriefTextOf(state, state.lastParsedMcp));
}

export {
  ensureModelIds,
  isAgentsOwn,
  mcpFolderNamesOf,
  prepareTurnDelivery,
  registerMcpServers,
  sessionBriefTextOf,
};
