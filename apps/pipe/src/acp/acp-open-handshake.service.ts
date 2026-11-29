import type {
  AcpAnswer,
  AcpConnection,
  AcpMcpServer,
  AcpSessionDeps,
  AgyRoster,
  JsonRecord,
} from "./acp.types.ts";
import { upstreamModelOf } from "./acp-args.policy.ts";
import { isAuthRequired } from "./acp-control.policy.ts";
import { stringField } from "./acp-json.policy.ts";
import { acpMcpServerRecordsOf } from "./acp-mcp.policy.ts";
import { agyModeOf } from "./acp-permission-mode.policy.ts";

/*
 * The ACP session handshake of `acp-open.service.ts`: `session/resume` with `session/new` as its fallback, handing
 * the agent Desktop's MCP servers and, on a new session, the native system-prompt meta, then the launch's initial
 * model and effort. A resume carries no append: `agy` adds a resume's append to what the session already holds,
 * so the append the session was born with persists untouched.
 */

function metaFieldOf(meta: JsonRecord | undefined): JsonRecord {
  if (meta === undefined) {
    return {};
  }
  return { _meta: meta };
}

async function openOrResumeAcp(
  connection: AcpConnection,
  options: {
    readonly cwd: string;
    readonly resume: string | undefined;
    readonly mcpServers: readonly AcpMcpServer[];
    readonly newSystemPromptMeta: JsonRecord | undefined;
  },
): Promise<{
  readonly acpSessionId: string | undefined;
  readonly isResumed: boolean;
  readonly answer: AcpAnswer;
}> {
  const mcpServers = acpMcpServerRecordsOf(options.mcpServers);
  if (options.resume !== undefined) {
    const resumed = await connection.request("session/resume", {
      sessionId: options.resume,
      cwd: options.cwd,
      mcpServers,
    });
    if (resumed.kind === "result" || isAuthRequired(resumed)) {
      return { acpSessionId: options.resume, isResumed: resumed.kind === "result", answer: resumed };
    }
  }
  const created = await connection.request("session/new", {
    cwd: options.cwd,
    mcpServers,
    ...metaFieldOf(options.newSystemPromptMeta),
  });
  let acpSessionId: string | undefined;
  if (created.kind === "result") {
    acpSessionId = stringField(created.result, "sessionId");
  }
  return { acpSessionId, isResumed: false, answer: created };
}

/**
 * Applies the session's model, effort and permission mode to a newly opened `agy` session: the model and mode the
 * session holds now, which a reopen after `agy` died keeps, not only those it was launched with.
 */
async function applyInitialConfig(
  connection: AcpConnection,
  options: {
    readonly acpSessionId: string;
    readonly roster: AgyRoster;
    readonly deps: AcpSessionDeps;
    readonly model: string | undefined;
    readonly permissionMode: string;
  },
): Promise<void> {
  const { launch, prefix } = options.deps;
  if (options.model?.startsWith(prefix) === true) {
    const upstream = upstreamModelOf(options.model, options.roster, prefix);
    await connection.request("session/set_config_option", {
      sessionId: options.acpSessionId,
      configId: "model",
      value: upstream,
    });
  }
  if (launch.effort !== undefined) {
    await connection.request("session/set_config_option", {
      sessionId: options.acpSessionId,
      configId: "thought_level",
      value: launch.effort,
    });
  }
  const mode = agyModeOf(options.permissionMode);
  if (mode !== undefined) {
    const answer = await connection.request("session/set_mode", {
      sessionId: options.acpSessionId,
      modeId: mode,
    });
    if (answer.kind !== "result") {
      options.deps.log(`seatd-pipe: agy did not take permission mode ${mode}`);
    }
  }
}

export { applyInitialConfig, openOrResumeAcp };
