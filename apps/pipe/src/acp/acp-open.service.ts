import type {
  AcpConnection,
  AcpMcpServer,
  AcpSessionDeps,
  AgyCommand,
  AgyRoster,
  JsonRecord,
  SessionRecordStore,
  TranscriptStore,
} from "./acp.types.ts";
import { DEFAULT_CONTEXT_WINDOW, rosterOfSession } from "./acp-args.policy.ts";
import { bridgeClientInfoOf } from "./acp-client-info.policy.ts";
import { unusableReasonOf } from "./acp-control.policy.ts";
import { systemInitFrame } from "./acp-frames.policy.ts";
import { nativeNewSessionMetaOf } from "./acp-guidance.policy.ts";
import { recordField } from "./acp-json.policy.ts";
import { readMcpStatus } from "./acp-mcp-readback.service.ts";
import { unwaitedWatchOf, watchesOf } from "./acp-mcp-status.policy.ts";
import type { AppliedMcpServer, McpWatch, OwnMcpServer } from "./acp-mcp-status.types.ts";
import type { Handoff } from "./acp-open-handoff.policy.ts";
import { pendingHandoffOf, unresumedNoteOf } from "./acp-open-handoff.policy.ts";
import { applyInitialConfig, openOrResumeAcp, resolveInitialModel } from "./acp-open-handshake.service.ts";
import { type ExistingTranscript, readTranscriptOf, resumedOf } from "./acp-open-transcript.service.ts";
import { lastUserSessionTitle } from "./acp-session-title.service.ts";
import { lastUuidOfTranscript } from "./acp-transcript.policy.ts";
import { createTurnDrawer, type TurnDrawer } from "./acp-turn.service.ts";

/*
 * Opens or resumes the underlying `agy acp` session: negotiates capabilities, hands Desktop's MCP server list
 * (external + loopback SDK bridge) to `session/resume` / `session/new`, applies initial model and effort, reads
 * any existing Claude transcript to build a lossy handoff prompt when switching mid-session, and writes Claude's
 * initial `system init` frame and records the session id in `<config>/sessions/<pid>.json`. A failed open closes
 * the agent it started.
 */

const ACP_PROTOCOL_VERSION = 1;

interface LiveSession {
  readonly connection: AcpConnection;
  readonly acpSessionId: string;
  readonly sessionId: string;
  readonly isFreshAgySession: boolean;
  readonly hasNativeSystemPromptAppend: boolean;
  readonly transcript: TranscriptStore;
  readonly sessionRecord: SessionRecordStore;
  readonly drawer: TurnDrawer;
  readonly canTakeImages: boolean;
  readonly roster: AgyRoster;
  /** When each MCP server was handed to this `agy` process; `agy`'s own servers are watched from its start. */
  readonly mcpWatches: Map<string, McpWatch>;
  readonly ownMcpWatch: McpWatch;
}

interface OpenedAcpResult {
  readonly live: LiveSession | undefined;
  readonly currentModel: string;
  readonly pendingHandoff: Handoff | undefined;
  readonly unusableReason: string | undefined;
}

interface OpenSessionOptions {
  /**
   * The Desktop session's id from its start: `--resume`, `--session-id`, or one the bridge minted, as Claude Code mints
   * its own. SessionStart's hooks are told it before `agy` starts, so `agy`'s id stays its own, behind the session map.
   */
  readonly sessionId: string;
  /** What SessionStart's hooks exported, for `agy`'s environment. */
  readonly hookEnv: Readonly<Record<string, string>>;
  readonly acpServers: readonly AcpMcpServer[];
  readonly appliedMcp: readonly AppliedMcpServer[];
  readonly ownMcpServers?: readonly OwnMcpServer[] | undefined;
  readonly currentModel: string;
  readonly currentEffort?: string | undefined;
  readonly permissionMode: string;
  readonly resumeSessionId?: string | undefined;
  readonly shouldSkipSystemInit?: boolean | undefined;
  readonly systemPromptAppend?: string | undefined;
  /** The local skill index, appended only when the session is new; a resume keeps the copy it was born with. */
  readonly skillIndex?: string | undefined;
  /** The process's `<pid>.json`, written from startup; an opened session records its final session id there. */
  readonly sessionRecord: SessionRecordStore;
  commands(): readonly AgyCommand[];
  skills?(): readonly string[];
  toolsListedAt(serverName: string): number | undefined;
  onConnection(connection: AcpConnection): void;
}

/** A failed open stops the agent it started, so no child or stream reader outlives the attempt. */
function failedOpen(
  connection: AcpConnection | undefined,
  options: { readonly currentModel: string; readonly reason: string },
): OpenedAcpResult {
  connection?.close();
  return {
    live: undefined,
    currentModel: options.currentModel,
    pendingHandoff: undefined,
    unusableReason: options.reason,
  };
}

async function emitSystemInit(
  deps: AcpSessionDeps,
  options: {
    readonly sessionId: string;
    readonly model: string;
    readonly sessionOptions: OpenSessionOptions;
    readonly watches: ReadonlyMap<string, McpWatch>;
    readonly ownWatch: McpWatch;
  },
): Promise<void> {
  const { sessionOptions } = options;
  const mcp = await readMcpStatus(deps, {
    applied: sessionOptions.appliedMcp,
    own: sessionOptions.ownMcpServers,
    watches: options.watches,
    ownWatch: options.ownWatch,
    manifests: new Map(),
    toolsListedAt: (serverName: string) => sessionOptions.toolsListedAt(serverName),
    isDescribed: false,
  });
  // An `available_commands_update` read in the same chunk as the session/new answer is drained first.
  await Promise.resolve();
  deps.writeLine(
    systemInitFrame(
      { sessionId: options.sessionId, uuid: () => deps.uuid() },
      {
        cwd: deps.cwd,
        model: options.model,
        permissionMode: sessionOptions.permissionMode,
        commands: sessionOptions.commands(),
        version: deps.launch.version,
        mcpServers: mcp.rows,
        skills: sessionOptions.skills?.() ?? [],
      },
    ),
  );
}

function drawerOf(
  deps: AcpSessionDeps,
  options: {
    readonly sessionId: string;
    readonly transcript: TranscriptStore;
    readonly parentSessionId: string;
  },
): TurnDrawer {
  return createTurnDrawer({
    owner: {
      sessionId: options.sessionId,
      cwd: deps.cwd,
      version: deps.launch.version,
      entrypoint: "claude-desktop",
    },
    transcript: options.transcript,
    parentSessionId: options.parentSessionId,
    subagentWatch: deps.subagentWatch,
    now: () => deps.now(),
    uuid: () => deps.uuid(),
    writeLine: (line: JsonRecord): void => deps.writeLine(line),
    log: (line: string): void => deps.log(line),
  });
}

async function buildLiveSession(
  deps: AcpSessionDeps,
  options: {
    readonly connection: AcpConnection;
    readonly acpSessionId: string;
    readonly isResumed: boolean;
    readonly hasNativeSystemPromptAppend: boolean;
    readonly lastSyncedUuid: string | null | undefined;
    readonly existing: ExistingTranscript | undefined;
    readonly openResult: JsonRecord;
    readonly canTakeImages: boolean;
    readonly resumeId: string | undefined;
    readonly sessionOptions: OpenSessionOptions;
    readonly opened: { readonly agyStartedAt: number; readonly wait: McpWatch };
  },
): Promise<OpenedAcpResult> {
  const { sessionOptions } = options;
  const roster = rosterOfSession(options.openResult, DEFAULT_CONTEXT_WINDOW);
  const { nextModel, chosenModel } = resolveInitialModel(deps, sessionOptions.currentModel, roster);
  const configured = await applyInitialConfig(options.connection, {
    acpSessionId: options.acpSessionId,
    roster,
    deps,
    model: chosenModel,
    effort: sessionOptions.currentEffort ?? deps.launch.effort,
    permissionMode: sessionOptions.permissionMode,
  });
  if (configured.kind === "ended") {
    return failedOpen(options.connection, {
      currentModel: sessionOptions.currentModel,
      reason: unusableReasonOf(configured, options.connection.lastWords()),
    });
  }
  const sessionId = options.resumeId ?? sessionOptions.sessionId;
  const { transcript, text: existingTranscript } =
    options.existing ?? (await readTranscriptOf(deps, sessionId));
  const lastUuid = lastUuidOfTranscript(existingTranscript);
  const drawer = drawerOf(deps, { sessionId, transcript, parentSessionId: options.acpSessionId });
  drawer.setParentUuid(lastUuid);
  await sessionOptions.sessionRecord.write({
    isBusy: false,
    sessionId,
    userTitle: lastUserSessionTitle(existingTranscript, deps.now()),
  });
  await deps.sessionMap?.write(sessionId, { agySessionId: options.acpSessionId, lastSyncedUuid: lastUuid });
  const mcpWatches = watchesOf(
    sessionOptions.acpServers.map((server) => server.name),
    options.opened.wait,
  );
  const ownMcpWatch = unwaitedWatchOf(options.opened.agyStartedAt);
  if (sessionOptions.shouldSkipSystemInit !== true) {
    const watched = { watches: mcpWatches, ownWatch: ownMcpWatch };
    await emitSystemInit(deps, { sessionId, model: nextModel, sessionOptions, ...watched });
  }
  return {
    live: {
      connection: options.connection,
      acpSessionId: options.acpSessionId,
      sessionId,
      isFreshAgySession: !options.isResumed,
      hasNativeSystemPromptAppend: options.hasNativeSystemPromptAppend,
      transcript,
      sessionRecord: sessionOptions.sessionRecord,
      drawer,
      canTakeImages: options.canTakeImages,
      roster,
      mcpWatches,
      ownMcpWatch,
    },
    currentModel: nextModel,
    pendingHandoff: pendingHandoffOf(existingTranscript, options),
    unusableReason: undefined,
  };
}

/** Starts `agy`, runs ACP `initialize` + `session/resume|new`, and prepares the Desktop session state. */
async function openLiveAcpSession(
  deps: AcpSessionDeps,
  options: OpenSessionOptions,
): Promise<OpenedAcpResult> {
  const agyStartedAt = deps.now();
  const started = await deps.startAgy(deps.launch, { hookEnv: options.hookEnv });
  if (started.connection === undefined) {
    return failedOpen(undefined, { currentModel: options.currentModel, reason: started.reason });
  }
  const { connection } = started;
  options.onConnection(connection);
  const hello = await connection.request("initialize", {
    protocolVersion: ACP_PROTOCOL_VERSION,
    clientCapabilities: { elicitation: { form: {} } },
    clientInfo: bridgeClientInfoOf({ hasTitle: false }),
  });
  if (hello.kind !== "result") {
    return failedOpen(connection, {
      currentModel: options.currentModel,
      reason: unusableReasonOf(hello, connection.lastWords()),
    });
  }
  const canTakeImages =
    recordField(recordField(hello.result, "agentCapabilities"), "promptCapabilities")?.image === true;
  const nativePrompt = nativeNewSessionMetaOf(hello.result, {
    append: options.systemPromptAppend,
    skillIndex: options.skillIndex,
  });
  const resumeId = options.resumeSessionId ?? deps.launch.resume;
  const { mapped, existing } = await resumedOf(deps, resumeId);
  const since = deps.now();
  const opened = await openOrResumeAcp(connection, {
    cwd: deps.cwd,
    resume: mapped?.agySessionId ?? resumeId,
    mcpServers: options.acpServers,
    newSystemPromptMeta: nativePrompt.newMeta,
  });
  if (opened.answer.kind !== "result" || opened.acpSessionId === undefined) {
    return failedOpen(connection, {
      currentModel: options.currentModel,
      reason: unusableReasonOf(opened.answer, connection.lastWords()),
    });
  }
  const note = unresumedNoteOf({
    id: resumeId,
    isMapped: mapped !== undefined,
    isResumed: opened.isResumed,
    transcript: existing?.text,
  });
  if (note !== undefined) {
    deps.log(note);
  }
  return await buildLiveSession(deps, {
    connection,
    acpSessionId: opened.acpSessionId,
    isResumed: opened.isResumed,
    hasNativeSystemPromptAppend: nativePrompt.hasNativeAppend,
    lastSyncedUuid: mapped?.lastSyncedUuid,
    existing,
    openResult: opened.answer.result,
    canTakeImages,
    resumeId,
    sessionOptions: options,
    opened: { agyStartedAt, wait: { since, settledAt: deps.now() } },
  });
}

export type { LiveSession, OpenedAcpResult };
export { openLiveAcpSession };
