import type { AcpConnection, AcpSessionDeps, AcpSessionMapping } from "./acp.types.ts";
import { DEFAULT_CONTEXT_WINDOW, rosterOfSession } from "./acp-args.policy.ts";
import { bridgeClientInfoOf } from "./acp-client-info.policy.ts";
import { unopenedReasonOf, unusableReasonOf } from "./acp-control.policy.ts";
import { supportsNativeSystemPromptAppend } from "./acp-guidance.policy.ts";
import type { TurnOutput } from "./acp-interaction-work.types.ts";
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

/**
 * What the map is told of the servers `agy`'s conversation holds. They are fixed when it is created, so an open that
 * created one says what they are; a resume says it holds none only when the store was read clean just before it, so
 * a later launch that may not read the store (`--agy-reads=off`) resumes it rather than handing it over. Any other
 * resume says nothing, and the map keeps what it knew.
 */
function pinnedServersRecordOf(options: Handshaken): Pick<AcpSessionMapping, "hasPinnedServers"> {
  if (!options.isResumed) {
    return { hasPinnedServers: options.sessionOptions.acpServers.length > 0 };
  }
  if (options.hasCleanStore) {
    return { hasPinnedServers: false };
  }
  return {};
}

async function buildLiveSession(deps: AcpSessionDeps, options: Handshaken): Promise<OpenedAcpResult> {
  const { sessionOptions } = options;
  const roster = rosterOfSession(options.openResult, DEFAULT_CONTEXT_WINDOW);
  const { nextModel, chosenModel } = resolveInitialModel(deps, sessionOptions.currentModel, roster);
  const settled = await configureAndSettle(deps, options, { roster, model: chosenModel });
  if (settled === undefined || "reason" in settled) {
    return failedOpen(options.connection, {
      currentModel: sessionOptions.currentModel,
      reason: settled?.reason ?? unusableReasonOf({ kind: "ended" }, options.connection.lastWords()),
    });
  }
  const sessionId = options.resumeId ?? sessionOptions.sessionId;
  const { transcript, text: existingTranscript } =
    options.existing ?? (await readTranscriptOf(deps, sessionId));
  const lastUuid = lastUuidOfTranscript(existingTranscript);
  const drawer = drawerOf(deps, {
    sessionId,
    transcript,
    parentSessionId: options.acpSessionId,
    // A conversation asked for again, by a replacement or a resume, may hold children that finished unseen.
    isResumedConversation: options.resumeId !== undefined,
    connection: options.connection,
    onTurnOutput: (output: TurnOutput): void => sessionOptions.onTurnOutput?.(options.connection, output),
  });
  drawer.setParentUuid(lastUuid);
  await identifyOpenedSession(deps, options, { sessionId, existingTranscript });
  const watched = watchesAtOpen(deps, options);
  if (sessionOptions.shouldSkipSystemInit !== true) {
    const watches = { watches: watched.mcpWatches, ownWatch: watched.ownMcpWatch };
    const session = { sessionId, acpSessionId: options.acpSessionId, model: nextModel };
    await emitSystemInit(deps, { ...session, sessionOptions, ...watches });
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
    // The delivery cursor advances only once the open is adopted; a failed adoption leaves it where it was.
    sessionMapEntry: {
      agySessionId: options.acpSessionId,
      lastSyncedUuid: lastUuid,
      ...pinnedServersRecordOf(options),
    },
    unusableReason: undefined,
    effortRefusal: settled.effortRefusal,
  };
}

/** Records the title the person gave the session, as the open leaves it for later reads. */
async function identifyOpenedSession(
  deps: AcpSessionDeps,
  options: Handshaken,
  settled: { readonly sessionId: string; readonly existingTranscript: string | undefined },
): Promise<void> {
  await options.sessionOptions.sessionRecord.identify({
    sessionId: settled.sessionId,
    userTitle: lastUserSessionTitle(settled.existingTranscript, deps.now()),
  });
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
 * The Claude transcript a resume continues, what the map says of it, and which `agy` conversation is asked for. With
 * the MCP folder, `agy`'s own store is read first, whatever the map says, and a dead launcher's bridge servers are
 * taken out of it; a conversation the store shows clean is resumed, going on with its own context
 * (`hasCleanStore`). When the store cannot be read or made clean, the map decides as before: a conversation it says
 * holds none (such as one an earlier open cleaned, under `--agy-reads=off`) is resumed, and any other is handed over.
 */
async function resumePlanOf(
  deps: AcpSessionDeps,
  options: OpenSessionOptions,
): Promise<
  Awaited<ReturnType<typeof resumedOf>> & {
    readonly resumeId: string | undefined;
    readonly resume: AgyResume;
    readonly hasCleanStore: boolean;
  }
> {
  const resumeId = options.resumeSessionId ?? deps.launch.resume;
  const { mapped, existing } = await resumedOf(deps, resumeId);
  const resume = agyResumeOf(resumeId, { mapped, hasMcpFolder: deps.agyRegistration !== undefined });
  const held = mapped?.agySessionId ?? resumeId;
  if (held === undefined || deps.unpinAgyConversation === undefined) {
    return { resumeId, mapped, existing, resume, hasCleanStore: false };
  }
  const unpinned = await deps.unpinAgyConversation(held);
  if (unpinned.kind === "kept") {
    if (resume.agySessionId === undefined) {
      deps.log(`seatd-pipe: left agy's conversation ${held} as it was: ${unpinned.reason}`);
    }
    return { resumeId, mapped, existing, resume, hasCleanStore: false };
  }
  if (unpinned.removed > 0) {
    deps.log(`seatd-pipe: took ${unpinned.removed} dead bridge servers out of agy's conversation ${held}`);
  }
  return {
    resumeId,
    mapped,
    existing,
    resume: { agySessionId: held, lastSyncedUuid: mapped?.lastSyncedUuid, why: undefined },
    hasCleanStore: true,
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
  const hasNativeAppend = supportsNativeSystemPromptAppend(hello.result);
  const brief = nativeBriefOf(options, hasNativeAppend);
  const { resumeId, mapped, existing, resume, hasCleanStore } = await resumePlanOf(deps, options);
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
      reason: unopenedReasonOf(opened.answer, connection.lastWords()),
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
    hasCleanStore,
    sessionOptions: options,
    opened: { agyStartedAt, since },
  });
}

export type { LiveSession, OpenedAcpResult } from "./acp-open.types.ts";
export { openLiveAcpSession };
