import type {
  AcpAnswer,
  AcpConnection,
  AcpMcpServer,
  AcpSessionDeps,
  AgyRoster,
  JsonRecord,
} from "./acp.types.ts";
import { desktopModelOf, upstreamModelOf } from "./acp-args.policy.ts";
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
    if (resumed.kind === "result" || resumed.kind === "ended" || isAuthRequired(resumed)) {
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

type InitialConfigResult = { readonly kind: "ok" } | { readonly kind: "ended" };

async function sendInitialConfig(
  connection: AcpConnection,
  deps: AcpSessionDeps,
  options: { readonly method: string; readonly params: JsonRecord; readonly refusalPrefix: string },
): Promise<InitialConfigResult> {
  const answer = await connection.request(options.method, options.params);
  if (answer.kind === "ended") {
    return answer;
  }
  if (answer.kind === "refused") {
    deps.log(`${options.refusalPrefix}: ${answer.message}`);
  }
  return { kind: "ok" };
}

/**
 * Applies the session's model, effort and permission mode to a newly opened `agy` session: the model, effort and mode
 * the session holds now, which a reopen after `agy` died keeps, not only those it was launched with. Returns
 * `{ kind: "ended" }` if `agy` exits mid-configuration so the caller fails the open cleanly.
 */
async function applyInitialConfig(
  connection: AcpConnection,
  options: {
    readonly acpSessionId: string;
    readonly roster: AgyRoster;
    readonly deps: AcpSessionDeps;
    readonly model: string | undefined;
    readonly effort?: string | undefined;
    readonly permissionMode: string;
  },
): Promise<InitialConfigResult> {
  const { launch, prefix } = options.deps;
  if (options.model?.startsWith(prefix) === true) {
    const upstream = upstreamModelOf(options.model, options.roster, prefix);
    const modelResult = await sendInitialConfig(connection, options.deps, {
      method: "session/set_config_option",
      params: { sessionId: options.acpSessionId, configId: "model", value: upstream },
      refusalPrefix: `seatd-pipe: agy refused initial model ${upstream}`,
    });
    if (modelResult.kind === "ended") {
      return modelResult;
    }
  }
  const effort = options.effort ?? launch.effort;
  if (effort !== undefined) {
    const effortResult = await sendInitialConfig(connection, options.deps, {
      method: "session/set_config_option",
      params: { sessionId: options.acpSessionId, configId: "thought_level", value: effort },
      refusalPrefix: `seatd-pipe: agy refused initial effort ${effort}`,
    });
    if (effortResult.kind === "ended") {
      return effortResult;
    }
  }
  const mode = agyModeOf(options.permissionMode);
  if (mode !== undefined) {
    return await sendInitialConfig(connection, options.deps, {
      method: "session/set_mode",
      params: { sessionId: options.acpSessionId, modeId: mode },
      refusalPrefix: `seatd-pipe: agy did not take permission mode ${mode}`,
    });
  }
  return { kind: "ok" };
}

function resolveInitialModel(
  deps: AcpSessionDeps,
  currentModel: string,
  roster: AgyRoster,
): { readonly nextModel: string; readonly chosenModel: string | undefined } {
  let chosenModel: string | undefined = currentModel;
  if (chosenModel === `${deps.prefix}default`) {
    chosenModel = deps.launch.model;
  }
  let nextModel = currentModel;
  if (chosenModel === undefined && roster.current !== undefined) {
    nextModel = desktopModelOf(roster.current, deps.prefix);
  }
  return { nextModel, chosenModel };
}

export { applyInitialConfig, openOrResumeAcp, resolveInitialModel };
