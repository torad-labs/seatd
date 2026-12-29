import type { AcpSessionDeps, AcpSessionMapping, AgyConnection, AgyRoster } from "./acp.types.ts";
import { desktopModelOf, upstreamModelOf } from "./acp-args.policy.ts";
import { unstartedReasonOf } from "./acp-control.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import type { TurnOutput } from "./acp-interaction-work.types.ts";
import { agyCatalogNameOf, unwaitedWatchOf } from "./acp-mcp-status.policy.ts";
import type { McpWatch } from "./acp-mcp-status.types.ts";
import type { OpenedAcpResult, OpenedAgy, OpenSessionOptions } from "./acp-open.types.ts";
import { openHandoffOf, unresumedNoteOf } from "./acp-open-handoff.policy.ts";
import { drawerOf, emitSystemInit } from "./acp-open-init.service.ts";
import { readTranscriptOf, resumedOf } from "./acp-open-transcript.service.ts";
import {
  type AgyResume,
  agyResumeOf,
  deliveredThrough,
  pendingHistoryOf,
} from "./acp-pinned-servers.policy.ts";
import { lastUserSessionTitle } from "./acp-session-title.service.ts";
import { lastUuidOfTranscript } from "./acp-transcript.policy.ts";
import type { AttachedFile } from "./agy-connection.types.ts";

/*
 * Opens the session's `agy`: on the conversation the session map names, or on a new one that is told what the Claude
 * transcript holds; then writes Claude's `system init` frame and records the session's id in
 * `<config>/sessions/<pid>.json`. A failed open closes the agent it started.
 */

/** A failed open stops the agent it started, so no child or stream reader outlives the attempt. */
function failedOpen(
  connection: AgyConnection | undefined,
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
 * What the map is told of the servers `agy`'s conversation holds. They are fixed when it is created: one made here
 * holds none, and neither does one whose store was read clean just before it was taken up. Any other says nothing,
 * and the map keeps what it knew.
 */
function pinnedServersRecordOf(opened: OpenedAgy): Pick<AcpSessionMapping, "hasPinnedServers"> {
  if (opened.isResumed && !opened.hasCleanStore) {
    return {};
  }
  return { hasPinnedServers: false };
}

/**
 * How each server is watched from this open: `agy` connects those of its MCP folder with its first turn, so they are
 * pending until then; one `agy`'s own config names is watched as `agy`'s own are, from the process's start.
 */
function watchesAtOpen(
  options: OpenSessionOptions,
  agyStartedAt: number,
): { readonly mcpWatches: Map<string, McpWatch>; readonly ownMcpWatch: McpWatch } {
  const ownMcpWatch = unwaitedWatchOf(agyStartedAt);
  const inFolder = new Set(options.mcpFolderServers);
  const pending = { since: agyStartedAt, settledAt: Number.POSITIVE_INFINITY };
  const mcpWatches = new Map(
    options.serverNames.map((name): [string, McpWatch] => {
      if (inFolder.has(name)) {
        return [name, pending];
      }
      return [name, ownMcpWatch];
    }),
  );
  for (const server of options.mcp.own ?? []) {
    if (!(server.isDisabled || mcpWatches.has(server.name))) {
      mcpWatches.set(server.name, ownMcpWatch);
    }
  }
  return { mcpWatches, ownMcpWatch };
}

/** Bind the result to the same open and registration as the call. Sanitized names can collide. */
function callWitness(
  watches: Map<string, McpWatch>,
  options: { server: string; owner(): string | undefined },
): (() => void) | undefined {
  const { server, owner } = options;
  const current = owner();
  if (current === undefined) {
    return undefined;
  }
  const names = [...watches.keys()].filter((key) => agyCatalogNameOf(key) === agyCatalogNameOf(server));
  const [name] = names;
  if (name === undefined || names.length !== 1) {
    return undefined;
  }
  const watch = watches.get(name);
  if (watch === undefined || !Number.isFinite(watch.since)) {
    return undefined;
  }
  return (): void => {
    if (watches.get(name) === watch && owner() === current) {
      watches.set(name, { ...watch, confirmedHere: () => owner() === current });
    }
  };
}

async function buildLiveSession(deps: AcpSessionDeps, opened: OpenedAgy): Promise<OpenedAcpResult> {
  const { sessionOptions, connection, agySessionId, currentModel } = opened;
  const sessionId = opened.resumeId ?? sessionOptions.sessionId;
  const { transcript, text: existingTranscript } =
    opened.existing ?? (await readTranscriptOf(deps, sessionId));
  const lastUuid = lastUuidOfTranscript(existingTranscript);
  const watched = watchesAtOpen(sessionOptions, opened.agyStartedAt);
  const drawer = drawerOf(deps, {
    witnessMcp: (server: string) =>
      callWitness(watched.mcpWatches, { server, owner: () => connection.workAtRisk?.().owner }),
    sessionId,
    transcript,
    parentSessionId: agySessionId,
    // A conversation asked for again, by a replacement or a resume, may hold children that finished unseen.
    isResumedConversation: opened.resumeId !== undefined,
    model: currentModel,
    connection,
    cwd: sessionOptions.cwd,
    onTurnOutput: (output: TurnOutput): void => sessionOptions.onTurnOutput?.(connection, output),
  });
  drawer.setParentUuid(lastUuid);
  // The title the person gave the session, as the open leaves it for later reads.
  await sessionOptions.sessionRecord.identify({
    sessionId,
    userTitle: lastUserSessionTitle(existingTranscript, deps.now()),
  });
  await emitSystemInit(deps, { sessionId, model: currentModel, ...watched, sessionOptions });
  const { pendingHandoff, unansweredPeers } = openHandoffOf(existingTranscript, {
    ...opened,
    save: (file: AttachedFile): string => connection.saveAttached(file),
    toGive: sessionOptions.toGive(),
  });
  const cursor = historyStart(opened, pendingHandoff?.history.length ?? 0);
  return {
    live: {
      pendingHistoryAfter: cursor,
      connection,
      agySessionId,
      sessionId,
      isFreshAgySession: !opened.isResumed,
      transcript,
      drawer,
      roster: opened.roster,
      ...watched,
      unansweredPeers: new Set(unansweredPeers),
    },
    currentModel,
    pendingHandoff,
    // The delivery cursor advances only once the open is adopted; a failed adoption leaves it where it was.
    sessionMapEntry: {
      agySessionId,
      lastSyncedUuid: lastUuid,
      ...pendingHistoryOf(cursor),
      ...pinnedServersRecordOf(opened),
    },
    unusableReason: undefined,
  };
}

function historyStart(opened: OpenedAgy, records: number): string | null | undefined {
  if (records === 0) {
    return undefined;
  }
  if (opened.isResumed) {
    return opened.lastSyncedUuid ?? null;
  }
  return null;
}

/**
 * The Claude transcript a resume continues, what the map says of it, and which `agy` conversation is asked for.
 * `agy`'s own store is read first, whatever the map says, and a dead launcher's bridge servers are
 * taken out of it; a conversation the store shows clean is resumed, going on with its own context
 * (`hasCleanStore`). When the store cannot be read or made clean, the map decides as before: a conversation it says
 * holds none is resumed, and any other is handed over.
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
  const resume = agyResumeOf(resumeId, mapped);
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
    resume: { agySessionId: held, lastSyncedUuid: deliveredThrough(mapped), why: undefined },
    hasCleanStore: true,
  };
}

/** The model the session runs: the one it holds, or the one it was launched with; `agy`'s own when it has neither. */
function askedModelOf(deps: AcpSessionDeps, currentModel: string): string | undefined {
  let asked: string | undefined = currentModel;
  if (currentModel === `${deps.prefix}default`) {
    asked = deps.launch.model;
  }
  if (asked?.startsWith(deps.prefix) !== true) {
    return undefined;
  }
  return asked;
}

/** Starts `agy` on the session's conversation, and prepares the Desktop session state. */
async function openLiveAcpSession(
  deps: AcpSessionDeps,
  options: OpenSessionOptions,
): Promise<OpenedAcpResult> {
  const agyStartedAt = deps.now();
  let { currentModel } = options;
  const { connection, reason } = deps.startAgy({ hookEnv: options.hookEnv });
  if (connection === undefined) {
    return failedOpen(undefined, { currentModel, reason });
  }
  options.onConnection(connection);
  let roster: AgyRoster;
  try {
    roster = await deps.readAgyRoster();
  } catch (error: unknown) {
    return failedOpen(connection, { currentModel, reason: unstartedReasonOf(describeError(error)) });
  }
  const { resumeId, mapped, existing, resume, hasCleanStore } = await resumePlanOf(deps, options);
  connection.instruct(options.brief());
  const asked = askedModelOf(deps, currentModel);
  let model: string | undefined;
  if (asked !== undefined) {
    model = upstreamModelOf(asked, roster, deps.prefix);
  }
  const opened = await connection.open({
    conversation: resume.agySessionId,
    model,
    effort: options.currentEffort,
    ...options.startSettings(),
  });
  if (opened.kind === "failed") {
    const words = opened.reason ?? connection.lastWords();
    return failedOpen(connection, { currentModel, reason: unstartedReasonOf(words) });
  }
  if (asked === undefined && opened.model !== undefined) {
    currentModel = desktopModelOf(opened.model, deps.prefix);
  }
  const unresumed = unresumedNoteOf({
    id: resumeId,
    isMapped: mapped !== undefined,
    isResumed: opened.isResumed,
    transcript: existing?.text,
    why: resume.why,
  });
  if (unresumed !== undefined) {
    deps.log(unresumed);
  }
  return await buildLiveSession(deps, {
    connection,
    agySessionId: opened.conversation,
    isResumed: opened.isResumed,
    lastSyncedUuid: resume.lastSyncedUuid,
    existing,
    roster,
    currentModel,
    resumeId,
    hasCleanStore,
    sessionOptions: options,
    agyStartedAt,
  });
}

export type { LiveSession, OpenedAcpResult } from "./acp-open.types.ts";
export { askedModelOf, openLiveAcpSession };
