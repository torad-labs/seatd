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
import { antigravitySystemPromptMetaOf } from "./acp-guidance.policy.ts";
import { stringField } from "./acp-json.policy.ts";
import { acpMcpServerRecordsOf } from "./acp-mcp.policy.ts";
import type { EffortRefusal } from "./acp-open.types.ts";
import { agyModeOf } from "./acp-permission-mode.policy.ts";

/*
 * The ACP session handshake of `acp-open.service.ts`: `session/resume` with `session/new` as its fallback, handing
 * the agent the servers that go over ACP and the session's brief (`acp-brief.policy.ts`), then the launch's initial
 * model and effort. The brief is only ever given on a `session/resume`. `agy` keeps an append given at `session/new`
 * for the life of the session, where it can never be corrected, while one given on a resume lasts for that `agy`
 * process and stands in place of the resume append before it, and a resume that carries none clears it (measured
 * with agy 1.5.22, December 2026). So a new session is created with no append and resumed at once with the brief,
 * every later resume carries the brief as it then is, and no session holds a stale one.
 */

function metaFieldOf(meta: JsonRecord | undefined): JsonRecord {
  if (meta === undefined) {
    return {};
  }
  return { _meta: meta };
}

interface BriefedResume {
  readonly sessionId: string;
  readonly cwd: string;
  readonly mcpServers: readonly AcpMcpServer[];
  /** The session's brief as it is now; none when the agent takes no appended system prompt or there is none. */
  readonly brief: string | undefined;
}

/** A `session/resume` carrying the servers that go over ACP and the brief, which every resume must carry. */
function resumeWithBrief(connection: AcpConnection, options: BriefedResume): Promise<AcpAnswer> {
  return connection.request("session/resume", {
    sessionId: options.sessionId,
    cwd: options.cwd,
    mcpServers: acpMcpServerRecordsOf(options.mcpServers),
    ...metaFieldOf(antigravitySystemPromptMetaOf(options.brief)),
  });
}

interface OpenedAcp {
  readonly acpSessionId: string | undefined;
  readonly isResumed: boolean;
  /** The brief reached the session, or there was none to give; false when the agent refused the resume carrying it. */
  readonly isBriefed: boolean;
  readonly answer: AcpAnswer;
}

async function openOrResumeAcp(
  connection: AcpConnection,
  options: Omit<BriefedResume, "sessionId"> & { readonly resume: string | undefined },
): Promise<OpenedAcp> {
  const { cwd, mcpServers, brief } = options;
  if (options.resume !== undefined) {
    const resumed = await resumeWithBrief(connection, { sessionId: options.resume, cwd, mcpServers, brief });
    if (resumed.kind === "result" || resumed.kind === "ended" || isAuthRequired(resumed)) {
      const isResumed = resumed.kind === "result";
      return { acpSessionId: options.resume, isResumed, isBriefed: isResumed, answer: resumed };
    }
  }
  const created = await connection.request("session/new", {
    cwd,
    mcpServers: acpMcpServerRecordsOf(mcpServers),
  });
  if (created.kind !== "result") {
    return { acpSessionId: undefined, isResumed: false, isBriefed: false, answer: created };
  }
  const acpSessionId = stringField(created.result, "sessionId");
  if (acpSessionId === undefined || brief === undefined) {
    return { acpSessionId, isResumed: false, isBriefed: true, answer: created };
  }
  const briefed = await resumeWithBrief(connection, { sessionId: acpSessionId, cwd, mcpServers, brief });
  if (briefed.kind === "ended") {
    return { acpSessionId, isResumed: false, isBriefed: false, answer: briefed };
  }
  return { acpSessionId, isResumed: false, isBriefed: briefed.kind === "result", answer: created };
}

type SentConfig =
  | { readonly kind: "ok" }
  | { readonly kind: "ended" }
  | { readonly kind: "refused"; readonly reason: string; readonly message: string };

/** How the initial configuration went; `effortRefusal` is what `agy` said when it opened without the effort asked for. */
type InitialConfigResult =
  | Exclude<SentConfig, { kind: "ok" }>
  | { readonly kind: "ok"; readonly effortRefusal: EffortRefusal | undefined };

async function sendInitialConfig(
  connection: AcpConnection,
  deps: AcpSessionDeps,
  options: { readonly method: string; readonly params: JsonRecord; readonly refusalPrefix: string },
): Promise<SentConfig> {
  const answer = await connection.request(options.method, options.params);
  if (answer.kind === "ended") {
    return answer;
  }
  if (answer.kind === "refused") {
    // The reason a failed open gives Desktop: what was refused, in agy's own words.
    const reason = `${options.refusalPrefix}: ${answer.message}`;
    deps.log(reason);
    return { kind: "refused", reason, message: answer.message };
  }
  return { kind: "ok" };
}

/**
 * Applies the session's model, effort and permission mode to a newly opened `agy` session: the model, effort and mode
 * the session holds now, which a reopen after `agy` died keeps, not only those it was launched with. Returns
 * `{ kind: "ended" }` if `agy` exits mid-configuration so the caller fails the open cleanly. A refused model or
 * permission mode fails the open: the session would run something other than what was chosen. A refused effort does
 * not: a level the model does not offer (a session at `max` switched to a model without it) leaves `agy` at the
 * level it has, and the caller is told the effort was not taken so the session stops reporting it.
 */
async function applyInitialConfig(
  connection: AcpConnection,
  options: {
    readonly acpSessionId: string;
    readonly roster: AgyRoster;
    readonly deps: AcpSessionDeps;
    readonly model: string | undefined;
    readonly effort?: string | undefined;
    /** Told the refusal the moment `agy` gives it, before this open awaits the mode or the session record. */
    readonly onEffortRefused?: ((refusal: EffortRefusal) => void) | undefined;
    readonly permissionMode: string;
  },
): Promise<InitialConfigResult> {
  const { prefix } = options.deps;
  if (options.model?.startsWith(prefix) === true) {
    const upstream = upstreamModelOf(options.model, options.roster, prefix);
    const modelResult = await sendInitialConfig(connection, options.deps, {
      method: "session/set_config_option",
      params: { sessionId: options.acpSessionId, configId: "model", value: upstream },
      refusalPrefix: `seatd-pipe: agy refused initial model ${upstream}`,
    });
    if (modelResult.kind !== "ok") {
      return modelResult;
    }
  }
  let effortRefusal: EffortRefusal | undefined;
  if (options.effort !== undefined) {
    const effortResult = await sendInitialConfig(connection, options.deps, {
      method: "session/set_config_option",
      params: { sessionId: options.acpSessionId, configId: "thought_level", value: options.effort },
      refusalPrefix: `seatd-pipe: agy refused initial effort ${options.effort}`,
    });
    if (effortResult.kind === "ended") {
      return effortResult;
    }
    if (effortResult.kind === "refused") {
      effortRefusal = { effort: options.effort, message: effortResult.message };
      // Said now, not after the open: a session closed while the mode or the session record is awaited still
      // answers the change that asked for this level with what `agy` said of it.
      options.onEffortRefused?.(effortRefusal);
    }
  }
  const mode = agyModeOf(options.permissionMode);
  if (mode !== undefined) {
    const modeResult = await sendInitialConfig(connection, options.deps, {
      method: "session/set_mode",
      params: { sessionId: options.acpSessionId, modeId: mode },
      refusalPrefix: `seatd-pipe: agy did not take permission mode ${mode}`,
    });
    if (modeResult.kind !== "ok") {
      return modeResult;
    }
  }
  return { kind: "ok", effortRefusal };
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

export type { BriefedResume };
export { applyInitialConfig, openOrResumeAcp, resolveInitialModel, resumeWithBrief };
