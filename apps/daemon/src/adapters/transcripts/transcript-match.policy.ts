import { hasNativePeerReceipt } from "./peer-receipt.policy.ts";
import { normalizeTranscriptText } from "./transcript.policy.ts";
import { extractUserText, turnIdOf } from "./turn-extraction.policy.ts";

/*
 * Which lines of a transcript are a user turn that holds a message. A delivery is confirmed on one of them by its
 * number among them, so whoever looks for that turn again counts with these same rules.
 */

/** Characters JSON writes as themselves, never as an escape. */
const LITERAL_RUN = /[A-Za-z0-9_.:-]{4,}/gu;
/** Runs beyond the few longest add little to the cost of ruling a line out. */
const MAX_LITERAL_RUNS = 6;

const MAX_LINE_MIB = 16;
const KIBIBYTE = 1024;
/** A longer line is held by no reader, and so is nobody's turn, whoever counts and however much it reads at once. */
const MAX_LINE_BYTES: number = MAX_LINE_MIB * KIBIBYTE * KIBIBYTE;

/** The most bytes one UTF-16 unit takes. */
const UTF8_UNIT_BYTES = 3;
const ENCODER = new TextEncoder();

/**
 * What a user turn must hold for a message to match it. `literals` are runs of the message that JSON
 * writes as themselves, longest first, so a raw line that lacks any of them cannot hold the message
 * and is skipped without parsing. A message with no such run parses every line.
 */
interface TurnQuery {
  readonly normalized: string;
  readonly literals: readonly string[];
  readonly nativeMessageId?: string | undefined;
}

function turnQuery(normalized: string, nativeMessageId?: string): TurnQuery {
  if (nativeMessageId !== undefined) {
    return { normalized: nativeMessageId, literals: [nativeMessageId], nativeMessageId };
  }
  const runs = new Set<string>(normalized.match(LITERAL_RUN) ?? []);
  const literals = [...runs].sort((left, right) => right.length - left.length).slice(0, MAX_LITERAL_RUNS);
  return { normalized, literals };
}

/** A line that is a user turn holding the message, and the id that tells it from a copy of it, if it has one. */
type TurnMatch = { readonly kind: "match"; readonly turnId: string | undefined } | { readonly kind: "none" };

const NO_MATCH: TurnMatch = { kind: "none" };

function matchUserTurn(line: string, query: TurnQuery): TurnMatch {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return NO_MATCH;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return NO_MATCH;
    }
    throw error;
  }
  if (query.nativeMessageId !== undefined) {
    if (hasNativePeerReceipt(parsed, query.nativeMessageId)) {
      return { kind: "match", turnId: `peer:${query.nativeMessageId}` };
    }
    return NO_MATCH;
  }
  const userText = extractUserText(parsed);
  if (userText === undefined || !normalizeTranscriptText(userText).includes(query.normalized)) {
    return NO_MATCH;
  }
  return { kind: "match", turnId: turnIdOf(parsed) };
}

function isOverlong(line: string): boolean {
  // Most lines are far too short for their bytes to need counting.
  return line.length > MAX_LINE_BYTES / UTF8_UNIT_BYTES && ENCODER.encode(line).length > MAX_LINE_BYTES;
}

/** The match for one line, parsed only when it holds every literal the query has. */
function matchLine(line: string, query: TurnQuery): TurnMatch {
  if (query.literals.every((literal) => line.includes(literal)) && !isOverlong(line)) {
    return matchUserTurn(line, query);
  }
  return NO_MATCH;
}

/** Whether a match is a turn not counted yet. The id of one that is joins `counted`. */
function isNewTurn(match: TurnMatch, counted: Set<string>): boolean {
  if (match.kind !== "match") {
    return false;
  }
  if (match.turnId === undefined) {
    return true;
  }
  if (counted.has(match.turnId)) {
    return false;
  }
  counted.add(match.turnId);
  return true;
}

export type { TurnQuery };
export { isNewTurn, MAX_LINE_BYTES, matchLine, turnQuery };
