import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isHostSession } from "@seatd/protocol/host-session";
import type { ClaudeLaunchArgs } from "../../acp/acp.types.ts";
import { claudeProjectFolderOf } from "../../acp/acp-args.policy.ts";
import { claudeConfigDirOf, claudeTranscriptPathOf } from "../../acp/acp-files.adapter.ts";
import { handoffPromptOf, recordsOfJsonl } from "../../acp/acp-handoff.policy.ts";
import {
  arrayField,
  isJsonRecord,
  parseJsonRecordLine,
  recordField,
  stringField,
} from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { systemStepsOf } from "../../drivers/agy/agy-pipe-context.policy.ts";
import { FULL_TRANSCRIPT_NAME, join } from "./agy-folder.policy.ts";

/*
 * Stateless cross-provider transcript handoff for the terminal `InteractiveAgy` path (`runDirect`):
 * compares Claude Desktop's `<config>/projects/<slug>/<sessionId>.jsonl` with AGY's own
 * `brain/<conversationId>/.system_generated/logs/transcript_full.jsonl` on disk at root `PreInvocation`.
 *
 * Keeps zero cursors, shadow transcripts, or session state in `seatd-pipe`. Each injected handoff step carries
 * `[Transcript from Claude Desktop (through <uuid>)]`, which AGY records in its own `transcript_full.jsonl` so
 * subsequent invocations never re-inject turns AGY already holds.
 */

const HANDOFF_TITLE_PREFIX = "Transcript from Claude Desktop (through ";
const HANDOFF_MARKER = /\[Transcript from Claude Desktop \(through (?<uuid>[A-Za-z0-9._-]+)\)\]/gu;
const AGY_TOOL_ID_PREFIX = "agy_";

interface TranscriptHandoffOptions {
  readonly profile: string;
  readonly agyConversationId: string;
  readonly desktopSessionId?: string | undefined;
  readonly launch?: Pick<ClaudeLaunchArgs, "sessionId" | "resume"> | undefined;
  readonly cwd: string | undefined;
  readonly prefix: string;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

function resolveDesktopSessionId(
  options: TranscriptHandoffOptions,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  if (options.desktopSessionId !== undefined && options.desktopSessionId.length > 0) {
    return options.desktopSessionId;
  }
  const { launch } = options;
  if (launch?.sessionId !== undefined && launch.sessionId.length > 0) {
    return launch.sessionId;
  }
  if (launch?.resume !== undefined && launch.resume.length > 0) {
    return launch.resume;
  }
  const host = env.CLAUDE_CODE_HOST_SESSION_ID;
  if (host !== undefined && isHostSession(host)) {
    return host.slice("local_".length);
  }
  return undefined;
}

function readRegularFileText(path: string | undefined): string | undefined {
  if (path === undefined || path.length === 0) {
    return undefined;
  }
  try {
    if (!existsSync(path) || realpathSync(path) !== path) {
      return undefined;
    }
    return readFileSync(path, "utf8");
  } catch (error: unknown) {
    if (!(error instanceof Error)) {
      throw error;
    }
    return undefined;
  }
}

function candidateFoldersOf(
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): readonly string[] {
  const candidates = [cwd];
  const logicalPwd = env.PWD;
  if (logicalPwd?.startsWith("/") === true && logicalPwd !== cwd) {
    try {
      if (existsSync(logicalPwd) && realpathSync(logicalPwd) === cwd) {
        candidates.push(logicalPwd);
      }
    } catch (error: unknown) {
      if (!(error instanceof Error)) {
        throw error;
      }
    }
  }
  return candidates;
}

function readDesktopTranscriptText(
  cwd: string,
  desktopSessionId: string,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const configDir = claudeConfigDirOf({ ...env });
  for (const folder of candidateFoldersOf(cwd, env)) {
    const path = claudeTranscriptPathOf(configDir, {
      projectSlug: claudeProjectFolderOf(folder),
      sessionId: desktopSessionId,
    });
    const text = readRegularFileText(path);
    if (text !== undefined && text.length > 0) {
      return text;
    }
  }
  return undefined;
}

function collectInjectedMarkers(content: string, target: Set<string>): void {
  for (const match of content.matchAll(HANDOFF_MARKER)) {
    const uuid = match.groups?.uuid;
    if (uuid !== undefined && uuid.length > 0) {
      target.add(uuid);
    }
  }
}

function readAgyTranscriptFacts(
  profile: string,
  agyConversationId: string,
): { readonly hasAgyHistory: boolean; readonly injectedUuids: ReadonlySet<string> } {
  const path = join(profile, "brain", agyConversationId, ".system_generated/logs", FULL_TRANSCRIPT_NAME);
  const text = readRegularFileText(path) ?? "";
  const injectedUuids = new Set<string>();
  let hasAgyHistory = false;
  for (const line of text.split("\n")) {
    const row = parseJsonRecordLine(line);
    const kind = stringField(row, "type");
    if (kind === "PLANNER_RESPONSE" || kind === "CHECKPOINT") {
      hasAgyHistory = true;
    } else if (kind === "SYSTEM_MESSAGE") {
      collectInjectedMarkers(stringField(row, "content") ?? "", injectedUuids);
    }
  }
  return { hasAgyHistory, injectedUuids };
}

function isAgyAssistantRecord(record: JsonRecord, prefix: string): boolean {
  if (stringField(record, "type") !== "assistant") {
    return false;
  }
  if (stringField(record, "entrypoint") === "agy-cli") {
    return true;
  }
  const model = stringField(recordField(record, "message"), "model") ?? "";
  return prefix.length > 0 && model.startsWith(prefix);
}

function isSyntheticAgyToolResult(record: JsonRecord): boolean {
  if (stringField(record, "type") !== "user") {
    return false;
  }
  const blocks = arrayField(recordField(record, "message"), "content").filter(isJsonRecord);
  return (
    blocks.length > 0 &&
    blocks.every(
      (block) =>
        stringField(block, "type") === "tool_result" &&
        (stringField(block, "tool_use_id") ?? "").startsWith(AGY_TOOL_ID_PREFIX),
    )
  );
}

function anchorIndexIn(
  completed: readonly JsonRecord[],
  options: {
    readonly hasAgyHistory: boolean;
    readonly injectedUuids: ReadonlySet<string>;
    readonly prefix: string;
  },
): number {
  let anchor = -1;
  for (let index = 0; index < completed.length; index += 1) {
    const record = completed[index];
    if (record !== undefined) {
      const uuid = stringField(record, "uuid") ?? "";
      const isInjected = uuid.length > 0 && options.injectedUuids.has(uuid);
      const isAgy = options.hasAgyHistory && isAgyAssistantRecord(record, options.prefix);
      if (isInjected || isAgy) {
        anchor = index;
      }
    }
  }
  while (anchor >= 0 && anchor + 1 < completed.length) {
    const next = completed[anchor + 1];
    if (next === undefined || !isSyntheticAgyToolResult(next)) {
      break;
    }
    anchor += 1;
  }
  return anchor;
}

function lastUuidIn(records: readonly JsonRecord[]): string | undefined {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const uuid = stringField(records[index], "uuid");
    if (uuid !== undefined && uuid.length > 0) {
      return uuid;
    }
  }
  return undefined;
}

function completedRecordsOf(desktopText: string): readonly JsonRecord[] {
  const all = recordsOfJsonl(desktopText);
  const lastCompletedAt = all.findLastIndex(
    (record) => stringField(record, "type") === "assistant" || record.isCompactSummary === true,
  );
  if (lastCompletedAt < 0) {
    return [];
  }
  return all.slice(0, lastCompletedAt + 1);
}

/**
 * Computes `PreInvocation` `injectSteps` for any completed Claude Desktop turns missing from AGY's transcript.
 * Excludes the trailing in-flight user message of the current turn so it is never duplicated.
 */
function readCrossProviderHandoff(options: TranscriptHandoffOptions): readonly JsonRecord[] {
  const env = options.env ?? Bun.env;
  const desktopSessionId = resolveDesktopSessionId(options, env);
  const { cwd } = options;
  if (
    desktopSessionId === undefined ||
    desktopSessionId.length === 0 ||
    cwd === undefined ||
    cwd.length === 0 ||
    options.profile.length === 0
  ) {
    return [];
  }
  const desktopText = readDesktopTranscriptText(cwd, desktopSessionId, env);
  if (desktopText === undefined) {
    return [];
  }
  const completed = completedRecordsOf(desktopText);
  const throughUuid = lastUuidIn(completed);
  if (completed.length === 0 || throughUuid === undefined) {
    return [];
  }
  const { hasAgyHistory, injectedUuids } = readAgyTranscriptFacts(options.profile, options.agyConversationId);
  const completedJsonl = completed.map((record) => JSON.stringify(record)).join("\n");
  if (!hasAgyHistory && injectedUuids.size === 0) {
    const full = handoffPromptOf(completedJsonl, { isResumed: false });
    if (full === undefined) {
      return [];
    }
    return systemStepsOf(`${HANDOFF_TITLE_PREFIX}${throughUuid})`, full);
  }
  const anchor = anchorIndexIn(completed, { hasAgyHistory, injectedUuids, prefix: options.prefix });
  const delta = completed.slice(anchor + 1);
  const hasForeignTurns = delta.some(
    (record) =>
      (stringField(record, "type") === "assistant" && !isAgyAssistantRecord(record, options.prefix)) ||
      record.isCompactSummary === true,
  );
  if (!hasForeignTurns) {
    return [];
  }
  let afterUuid: string | undefined;
  if (anchor >= 0) {
    afterUuid = stringField(completed[anchor], "uuid");
  }
  const text = handoffPromptOf(completedJsonl, { afterUuid, isResumed: anchor >= 0 });
  if (text === undefined) {
    return [];
  }
  return systemStepsOf(`${HANDOFF_TITLE_PREFIX}${throughUuid})`, text);
}

export type { TranscriptHandoffOptions };
export { readCrossProviderHandoff };
