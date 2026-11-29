import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { hostObserver } from "./_process-scope-fixtures.ts";
import { harnessLayoutOf } from "./_transcript-layouts.ts";
import { createTranscriptAdapter, type TranscriptAdapterDeps } from "./transcript.adapter.ts";
import { slugifyWorkDir } from "./transcript.policy.ts";

/** What the tests write a transcript from: a record as the harness writes it, or a line as it is. */
type TranscriptLine = Record<string, unknown> | string;

/** The key Claude Code writes a queued command's id under. */
const SOURCE_UUID_KEY = "source_uuid";

function lineText(entry: TranscriptLine): string {
  if (typeof entry === "string") {
    return entry;
  }
  return JSON.stringify(entry);
}

export type Adapter = ReturnType<typeof createTranscriptAdapter>;

/** Seconds since the epoch at which a test's transcripts were last written, in the order it writes them. */
export const WRITTEN_FIRST_S = 1000;
export const WRITTEN_SECOND_S = 2000;
export const WRITTEN_THIRD_S = 5000;
export const WRITTEN_LAST_S = 9000;

export function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad seat name: ${raw}`);
  }
  return parsed.value;
}

export function withHome(run: (homeDir: string) => void): void {
  // The kernel names a file by its real path, so a home under an aliased TMPDIR (macOS's /var is /private/var)
  // would never match the path a test builds from it.
  const homeDir = mkdtempSync(join(realpathSync(Bun.env.TMPDIR ?? "/tmp"), "seatd-transcript-"));
  try {
    run(homeDir);
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
}

/** The adapter over a home whose seats the harness profiles read, with the declarations the test gives. */
export function adapterFor(
  homeDir: string,
  getDeclaration: TranscriptAdapterDeps["getDeclaration"],
): Adapter {
  return createTranscriptAdapter({
    processObserver: hostObserver(),
    homeDir,
    layoutOf: harnessLayoutOf,
    getDeclaration,
  });
}

/** The path the adapter locates for a seat; throws when it locates none, so a test never reads a path that is not there. */
export function locatedPath(adapter: Adapter, seat: string): string {
  const source = adapter.locate(seatNamed(seat));
  if (source === undefined) {
    throw new Error(`no transcript is located for ${seat}`);
  }
  return source.path;
}

/** The byte size of a transcript that is there; throws when it is not. */
export function sizeOf(adapter: Adapter, path: string): number {
  const size = adapter.size(path);
  if (size === undefined) {
    throw new Error(`the transcript ${path} has no size`);
  }
  return size;
}

/** The session id the first seat is pinned to, and the other's for any other seat. */
export function pinnedIdOf(
  seat: SeatName,
  pins: { readonly firstSeat: string; readonly firstId: string; readonly otherId: string },
): string {
  if (seat === seatNamed(pins.firstSeat)) {
    return pins.firstId;
  }
  return pins.otherId;
}

export function claudePathFor(
  homeDir: string,
  options: { readonly workDir: string; readonly sessionId: string },
): string {
  const slug = slugifyWorkDir(options.workDir);
  return `${homeDir}/.claude/projects/${slug}/${options.sessionId}.jsonl`;
}

/** The real Codex layout: day-partitioned `rollout-<timestamp>-<uuid>.jsonl` (YYYY/MM/DD). */
export function codexRolloutPath(
  homeDir: string,
  options: { readonly day: string; readonly sessionId: string },
): string {
  const stamp = `${options.day.replaceAll("/", "-")}T05-02-01`;
  return `${homeDir}/.codex/sessions/${options.day}/rollout-${stamp}-${options.sessionId}.jsonl`;
}

/** Codex writes the seat's workDir into the first line, ahead of tens of KB of base instructions. */
export function codexSessionMeta(options: {
  readonly cwd: string;
  readonly padding?: number;
}): Record<string, unknown> {
  return {
    timestamp: new Date().toISOString(),
    type: "session_meta",
    payload: {
      id: "meta-id",
      cwd: options.cwd,
      originator: "codex-tui",
      instructions: "é".repeat(options.padding ?? 0),
    },
  };
}

export function setModifiedAt(path: string, epochSeconds: number): void {
  utimesSync(path, epochSeconds, epochSeconds);
}

export function ensureDir(path: string): void {
  const dir = path.slice(0, path.lastIndexOf("/"));
  mkdirSync(dir, { recursive: true });
}

export function writeTranscript(path: string, lines: TranscriptLine[]): void {
  ensureDir(path);
  const body = lines.map(lineText).join("\n");
  if (body.length === 0) {
    writeFileSync(path, "", "utf8");
    return;
  }
  writeFileSync(path, `${body}\n`, "utf8");
}

/** Writes the transcript again with one more line at its end, as the harness grows it. */
export function appendLine(path: string, line: TranscriptLine): void {
  writeFileSync(path, `${readFileSync(path, "utf8")}${lineText(line)}\n`);
}

export function userLine(text: string): Record<string, unknown> {
  return { type: "user", message: { role: "user", content: text } };
}

export function assistantLine(text: string): Record<string, unknown> {
  return { type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } };
}

export function codexUserLine(text: string): Record<string, unknown> {
  return {
    timestamp: new Date().toISOString(),
    ordinal: 0,
    type: "response_item",
    payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
  };
}

/** The completed UserMessage item Codex 0.159 writes after the response item of the same user turn. */
export function codexUserMessageEvent(text: string): Record<string, unknown> {
  return {
    timestamp: new Date().toISOString(),
    ordinal: 0,
    type: "event_msg",
    payload: {
      type: "item_completed",
      item: { type: "UserMessage", id: "item-1", content: [{ type: "text", text }] },
    },
  };
}

/** A Claude user turn with the uuid Claude stamps on every line. */
export function claudeUserLine(text: string, uuid: string): Record<string, unknown> {
  return { type: "user", uuid, message: { role: "user", content: text } };
}

/**
 * Words Claude Code took while a turn ran, as it records them: an attachment line with its own uuid, the words in the
 * queued command's `prompt`, and their id in its `source_uuid`. `prompt` may be a string or content blocks.
 */
export function claudeQueuedLine(
  prompt: unknown,
  options: { readonly sourceUuid: string; readonly commandMode?: string },
): Record<string, unknown> {
  return {
    type: "attachment",
    uuid: crypto.randomUUID(),
    attachment: {
      type: "queued_command",
      prompt,
      [SOURCE_UUID_KEY]: options.sourceUuid,
      commandMode: options.commandMode ?? "prompt",
      origin: { kind: "human" },
    },
  };
}

export function codexAssistantLine(text: string): Record<string, unknown> {
  return {
    timestamp: new Date().toISOString(),
    ordinal: 1,
    type: "response_item",
    payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
  };
}
