import type { ParsedMcpServers } from "../acp/acp.types.ts";
import { controlError } from "../acp/acp-control-frames.policy.ts";
import { stringField } from "../acp/acp-json.policy.ts";
import { parseInitializeMcpRequest } from "../acp/acp-mcp.policy.ts";
import type { CodexAsked, CodexState } from "./codex.types.ts";
import { answerOnceRestarted } from "./codex-restart.service.ts";

/*
 * Desktop's changes to a Codex session's connectors: the whole list replaced (`mcp_set_servers`), one connected again
 * (`mcp_reconnect`) and one switched off or on (`mcp_toggle`). Each changes what the session holds at once; Codex has
 * it once it has restarted with it (`codex-restart.service.ts`).
 */

/** Makes `servers` the session's. A Desktop server's tool list is kept until Desktop gives a new one or drops it. */
function takeCodexMcpServers(state: CodexState, servers: ParsedMcpServers): void {
  state.mcpServers = servers;
  for (const server of [...state.sdkManifests.keys()]) {
    if (!servers.sdkNames.includes(server)) {
      state.sdkManifests.delete(server);
    }
  }
  for (const [server, manifest] of servers.manifests) {
    state.sdkManifests.set(server, manifest);
  }
}

function setCodexMcpServers(state: CodexState, asked: CodexAsked): void {
  const before = state.mcpServers.allNames;
  const servers = parseInitializeMcpRequest(asked.request);
  takeCodexMcpServers(state, servers);
  answerOnceRestarted(state, asked, {
    added: servers.allNames.filter((server) => !before.includes(server)),
    removed: before.filter((server) => !servers.allNames.includes(server)),
    errors: servers.errors,
  });
}

/** The server a request names, when the session has it; else the request is refused, as Claude Code does. */
function serverNamedBy(state: CodexState, asked: CodexAsked, verb: string): string | undefined {
  const server = stringField(asked.request, "serverName");
  if (server === undefined) {
    state.deps.writeLine(controlError(asked.requestId, `${verb}: serverName must be a string`));
    return undefined;
  }
  if (!state.mcpServers.allNames.includes(server)) {
    state.deps.writeLine(controlError(asked.requestId, `Server not found: ${server}`));
    return undefined;
  }
  return server;
}

/** Codex connects its servers only as it starts, so one to connect again is one the running Codex was not given. */
function reconnectCodexMcpServer(state: CodexState, asked: CodexAsked): void {
  const server = serverNamedBy(state, asked, "mcp_reconnect");
  if (server === undefined) {
    return;
  }
  state.mcpOff.delete(server);
  state.openedMcp.delete(server);
  if (state.restartChoice?.answer === "wait") {
    // Pressed again after "Wait", which it takes back.
    state.restartChoice = undefined;
  }
  answerOnceRestarted(state, asked);
}

function toggleCodexMcpServer(state: CodexState, asked: CodexAsked): void {
  const server = serverNamedBy(state, asked, "mcp_toggle");
  if (server === undefined) {
    return;
  }
  const { enabled } = asked.request;
  if (enabled === true) {
    state.mcpOff.delete(server);
  } else if (enabled === false) {
    state.mcpOff.add(server);
  } else {
    state.deps.writeLine(controlError(asked.requestId, "mcp_toggle: enabled must be a boolean"));
    return;
  }
  answerOnceRestarted(state, asked);
}

export { reconnectCodexMcpServer, setCodexMcpServers, takeCodexMcpServers, toggleCodexMcpServer };
