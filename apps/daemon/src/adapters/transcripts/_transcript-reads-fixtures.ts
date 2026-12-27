import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { hostObserver } from "./_process-scope-fixtures.ts";
import { harnessLayoutOf } from "./_transcript-layouts.ts";
import { createTranscriptAdapter } from "./transcript.adapter.ts";
import { normalizeTranscriptText } from "./transcript.policy.ts";

const KIB = 1024;
/** How many times the filler's sentence repeats in one line, so a line is a few kilobytes long. */
const FILLER_SENTENCE_REPEATS = 40;
const encoder = new TextEncoder();

/** Counts the matches of a message in the bytes of [fromByte, toByte) of the transcript. */
function countRange(
  harness: Harness,
  stamped: string,
  range: { readonly from: number; readonly to: number },
): number {
  return harness.adapter.countMatches(harness.path, {
    fromByte: range.from,
    toByte: range.to,
    normalized: normalizeTranscriptText(stamped),
  });
}

export interface Harness {
  readonly homeDir: string;
  readonly path: string;
  readonly adapter: ReturnType<typeof createTranscriptAdapter>;
}

export const MIB: number = KIB * KIB;
/** A short stretch of filler, for a transcript that grows a little between two counts. */
export const SMALL_FILLER_BYTES = 1000;
export const WORK_DIR = "/home/m/x";

export function byteLength(text: string): number {
  return encoder.encode(text).length;
}

export function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad seat name: ${raw}`);
  }
  return parsed.value;
}

/** A home with one pinned claude seat, whose transcript path exists as a folder but not yet as a file. */
export function withClaudeSeat(run: (harness: Harness) => void): void {
  const homeDir = mkdtempSync(join(Bun.env.TMPDIR ?? "/tmp", "seatd-transcript-reads-"));
  try {
    const adapter = createTranscriptAdapter({
      processObserver: hostObserver(),
      homeDir,
      layoutOf: harnessLayoutOf,
      getDeclaration: () => ({ provider: "claude", workDir: WORK_DIR, harnessSessionId: "sess-reads" }),
    });
    const located = adapter.locate(seatNamed("builder-a"));
    if (located === undefined) {
      throw new Error("the pinned seat has a transcript path");
    }
    mkdirSync(located.path.slice(0, located.path.lastIndexOf("/")), { recursive: true });
    run({ homeDir, path: located.path, adapter });
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
}

export function jsonLine(entry: Record<string, unknown>): string {
  return `${JSON.stringify(entry)}\n`;
}

export function userTurn(text: string): string {
  return jsonLine({ type: "user", message: { role: "user", content: text } });
}

export function assistantTurn(text: string): string {
  return jsonLine({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
}

/** A tool result: a user-role line the harness writes that carries no text of the user's. */
export function toolResult(bytes: number): string {
  return jsonLine({
    type: "user",
    message: {
      role: "user",
      content: [{ type: "tool_result", content: "r".repeat(bytes) }],
    },
  });
}

/** Filler of about `bytes` bytes of assistant lines, with multibyte text so chunk edges fall inside characters. */
export function filler(bytes: number): string {
  const line = assistantTurn("é€ working through the change, step by step ".repeat(FILLER_SENTENCE_REPEATS));
  return line.repeat(Math.max(1, Math.ceil(bytes / byteLength(line))));
}

export function sizeOf(harness: Harness): number {
  const size = harness.adapter.size(harness.path);
  if (size === undefined) {
    throw new Error("the transcript exists");
  }
  return size;
}

/** The matches of a message in the whole transcript as it stands. */
export function countAll(harness: Harness, stamped: string): number {
  return countRange(harness, stamped, { from: 0, to: sizeOf(harness) });
}

/** The matches of a message in the transcript's first `toByte` bytes, as a baseline taken then read it. */
export function countUpTo(
  harness: Harness,
  query: { readonly stamped: string; readonly toByte: number },
): number {
  return countRange(harness, query.stamped, { from: 0, to: query.toByte });
}

/** The matches of a message in the bytes written since `fromByte`. */
export function countSince(
  harness: Harness,
  query: { readonly stamped: string; readonly fromByte: number },
): number {
  return countRange(harness, query.stamped, { from: query.fromByte, to: sizeOf(harness) });
}
