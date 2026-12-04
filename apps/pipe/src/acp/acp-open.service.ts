import type { AcpConnection, AcpSessionDeps } from "./acp.types.ts";
import { DEFAULT_CONTEXT_WINDOW, rosterOfSession } from "./acp-args.policy.ts";
import { bridgeClientInfoOf } from "./acp-client-info.policy.ts";
import { unusableReasonOf } from "./acp-control.policy.ts";
import { supportsNativeSystemPromptAppend } from "./acp-guidance.policy.ts";
import { recordField } from "./acp-json.policy.ts";
import type { Handshaken, OpenedAcpResult, OpenSessionOptions } from "./acp-open.types.ts";
import { pendingHandoffOf, unresumedNoteOf } from "./acp-open-handoff.policy.ts";
import { openOrResumeAcp, resolveInitialModel } from "./acp-open-handshake.service.ts";
import { drawerOf, emitSystemInit } from "./acp-open-init.service.ts";
import { configureAndSettle, watchesAtOpen } from "./acp-open-settle.service.ts";
import { readTranscriptOf, resumedOf } from "./acp-open-transcript.service.ts";
import { type AgyResume, agyResumeOf } from "./acp-pinned-servers.policy.ts";
import { lastUserSessionTitle } from "./acp-session-title.service.ts";
import { lastUuidOfTranscript } from "./acp-transcript.policy.ts";

/*
 * Opens or resumes the underlying `agy acp` session: negotiates capabilities, hands `session/resume` /
 * `session/new` the servers that go over ACP and the session's brief, applies initial model and effort, has `agy`
 * connect the servers of its MCP folder (`acp-open-gate.service.ts`), reads any existing Claude transcript to build
 * a lossy handoff prompt when switching mid-session, and writes Claude's initial `system init` frame and records the
 * session id in `<config>/sessions/<pid>.json`. A failed open closes the agent it started.
 */

const ACP_PROTOCOL_VERSION = 1;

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

async function buildLiveSession(deps: AcpSessionDeps, options: Handshaken): Promise<OpenedAcpResult> {
  const { sessionOptions } = options;
  const roster = rosterOfSession(options.openResult, DEFAULT_CONTEXT_WINDOW);
  const { nextModel, chosenModel } = resolveInitialModel(deps, sessionOptions.currentModel, roster);
  const settled = await configureAndSettle(deps, options, { roster, model: chosenModel });
  if (settled === undefined) {
    return failedOpen(options.connection, {
      currentModel: sessionOptions.currentModel,
      reason: unusableReasonOf({ kind: "ended" }, options.connection.lastWords()),
    });
  }
  const sessionId = options.resumeId ?? sessionOptions.sessionId;
  const { transcript, text: existingTranscript } =
    options.existing ?? (await readTranscriptOf(deps, sessionId));
  const lastUuid = lastUuidOfTranscript(existingTranscript);
  const drawer = drawerOf(deps, { sessionId, transcript, parentSessionId: options.acpSessionId });
  drawer.setParentUuid(lastUuid);
  await sessionOptions.sessionRecord.identify({
    sessionId,
    userTitle: lastUserSessionTitle(existingTranscript, deps.now()),
  });
  await deps.sessionMap?.write(sessionId, {
    agySessionId: options.acpSessionId,
    lastSyncedUuid: lastUuid,
    // A conversation's servers are fixed when it is created, so only an open that created one says what they are.
    ...(!options.isResumed && { hasPinnedServers: sessionOptions.acpServers.length > 0 }),
  });
  const watched = watchesAtOpen(deps, options);
  if (sessionOptions.shouldSkipSystemInit !== true) {
    const watches = { watches: watched.mcpWatches, ownWatch: watched.ownMcpWatch };
    await emitSystemInit(deps, { sessionId, model: nextModel, sessionOptions, ...watches });
  }
  return {
    live: {
      connection: options.connection,
      acpSessionId: options.acpSessionId,
      sessionId,
      isFreshAgySession: !options.isResumed,
      hasNativeSystemPromptAppend: options.hasNativeSystemPromptAppend,
      transcript,
      drawer,
      canTakeImages: options.canTakeImages,
      roster,
      ...watched,
      brief: { sent: settled.sentBrief },
      noticeChars: settled.noticeChars,
    },
    currentModel: nextModel,
    pendingHandoff: pendingHandoffOf(existingTranscript, options),
    unusableReason: undefined,
  };
}

/** The brief the handshake gives: none for an agent that takes no appended system prompt, which gets it by prompt. */
function nativeBriefOf(options: OpenSessionOptions, hasNativeAppend: boolean): string | undefined {
  if (!hasNativeAppend) {
    return undefined;
  }
  return options.brief();
}

function logUnresumed(deps: AcpSessionDeps, unresumed: Parameters<typeof unresumedNoteOf>[0]): void {
  const note = unresumedNoteOf(unresumed);
  if (note !== undefined) {
    deps.log(note);
  }
}

/**
 * The Claude transcript a resume continues, what the map says of it, and which `agy` conversation is asked for. A
 * conversation that would be handed over for the servers it may hold is first rid of a dead launcher's bridge
 * servers in `agy`'s own store; when that leaves it clean it is resumed, going on with its own context, and the map
 * says from then on that it holds none.
 */
async function resumePlanOf(
  deps: AcpSessionDeps,
  resumeId: string | undefined,
): Promise<Awaited<ReturnType<typeof resumedOf>> & { readonly resume: AgyResume }> {
  const { mapped, existing } = await resumedOf(deps, resumeId);
  const resume = agyResumeOf(resumeId, { mapped, hasMcpFolder: deps.agyRegistration !== undefined });
  const held = mapped?.agySessionId ?? resumeId;
  if (resume.agySessionId !== undefined || held === undefined || deps.unpinAgyConversation === undefined) {
    return { mapped, existing, resume };
  }
  const unpinned = await deps.unpinAgyConversation(held);
  if (unpinned.kind === "kept") {
    deps.log(
      `seatd-pipe: agy's conversation ${held} keeps the servers it was created with: ${unpinned.reason}`,
    );
    return { mapped, existing, resume };
  }
  if (unpinned.removed > 0) {
    deps.log(`seatd-pipe: took ${unpinned.removed} dead bridge servers out of agy's conversation ${held}`);
  }
  const lastSyncedUuid = mapped?.lastSyncedUuid ?? null;
  if (resumeId !== undefined) {
    await deps.sessionMap?.write(resumeId, { agySessionId: held, lastSyncedUuid, hasPinnedServers: false });
  }
  return { mapped, existing, resume: { agySessionId: held, lastSyncedUuid, why: undefined } };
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
  const hasNativeAppend = supportsNativeSystemPromptAppend(hello.result);
  const brief = nativeBriefOf(options, hasNativeAppend);
  const resumeId = options.resumeSessionId ?? deps.launch.resume;
  const { mapped, existing, resume } = await resumePlanOf(deps, resumeId);
  const since = deps.now();
  const opened = await openOrResumeAcp(connection, {
    cwd: deps.cwd,
    resume: resume.agySessionId,
    mcpServers: options.acpServers,
    brief,
  });
  if (opened.answer.kind !== "result" || opened.acpSessionId === undefined) {
    return failedOpen(connection, {
      currentModel: options.currentModel,
      reason: unusableReasonOf(opened.answer, connection.lastWords()),
    });
  }
  logUnresumed(deps, {
    id: resumeId,
    isMapped: mapped !== undefined,
    isResumed: opened.isResumed,
    transcript: existing?.text,
    why: resume.why,
  });
  return await buildLiveSession(deps, {
    connection,
    acpSessionId: opened.acpSessionId,
    isResumed: opened.isResumed,
    // An agent that refused the resume carrying the brief is given it with its first prompt instead.
    hasNativeSystemPromptAppend: hasNativeAppend && opened.isBriefed,
    sentBrief: brief,
    lastSyncedUuid: resume.lastSyncedUuid,
    existing,
    openResult: opened.answer.result,
    canTakeImages,
    resumeId,
    sessionOptions: options,
    opened: { agyStartedAt, since },
  });
}

export type { LiveSession, OpenedAcpResult } from "./acp-open.types.ts";
export { openLiveAcpSession };
