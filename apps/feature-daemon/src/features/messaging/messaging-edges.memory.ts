import type { SeatName } from "#kernel/seat-name.ts";
import type { TranscriptPort, TranscriptSource } from "./transcript.port.ts";

/** The range of a transcript's bytes `countMatches` searches, and the text it counts in it. */
interface MatchRange {
  readonly fromByte: number;
  readonly toByte: number;
  readonly normalized: string;
  readonly nativeMessageId?: string | undefined;
}

interface EdgeState {
  /** Each transcript file's text, by path. */
  readonly files: Map<string, string>;
  readonly receiptOffsets: Map<string, Map<string, number>>;
  readonly withoutTranscript: Set<SeatName>;
  readonly unwritten: Set<SeatName>;
  readonly hidden: Set<SeatName>;
  /** How many sessions a seat has started, which names the file its next write goes to. */
  readonly sessions: Map<SeatName, number>;
  isReadBroken: boolean;
  beforeRead: (() => void) | undefined;
}

function pathOf(state: EdgeState, seat: SeatName): string {
  return `/transcripts/${seat}-${state.sessions.get(seat) ?? 0}.jsonl`;
}

function guardRead(state: EdgeState): void {
  const pending = state.beforeRead;
  state.beforeRead = undefined;
  pending?.();
  if (state.isReadBroken) {
    throw new Error("the transcript cannot be read");
  }
}

const WHITESPACE_RUN = /\s+/gu;

/** How many times `needle`, which is not empty, occurs in `text`, not counting overlaps. */
function occurrencesOf(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

// The path is known as soon as the seat is, the file only once the agent has written to it, unless the
// seat was marked as one whose path is not known before then either, or as one no file is attributed to.
function locateIn(state: EdgeState, seat: SeatName): TranscriptSource | undefined {
  guardRead(state);
  if (state.withoutTranscript.has(seat) || state.unwritten.has(seat) || state.hidden.has(seat)) {
    return undefined;
  }
  const source: TranscriptSource = { path: pathOf(state, seat) };
  return source;
}

// As the real adapter: a file that is not there cannot be read, which is not the same as no matches.
function countMatchesIn(state: EdgeState, path: string, range: MatchRange): number {
  guardRead(state);
  if (range.nativeMessageId === undefined && range.normalized.length === 0) {
    return 0;
  }
  const content = state.files.get(path);
  if (content === undefined) {
    throw new Error(`no transcript at ${path}`);
  }
  if (range.nativeMessageId !== undefined) {
    const at = state.receiptOffsets.get(path)?.get(range.nativeMessageId);
    if (at !== undefined && at >= range.fromByte && at < range.toByte) {
      return 1;
    }
    return 0;
  }
  // As the real adapter, which compares each user turn's text normalized: a turn written over several lines matches
  // the message it was, since the needle is normalized too.
  return occurrencesOf(
    content.slice(range.fromByte, range.toByte).replaceAll(WHITESPACE_RUN, " "),
    range.normalized,
  );
}

function recordReceipt(state: EdgeState, seat: SeatName, messageId: string): void {
  const path = pathOf(state, seat);
  let receipts = state.receiptOffsets.get(path);
  if (receipts === undefined) {
    receipts = new Map();
    state.receiptOffsets.set(path, receipts);
  }
  const content = state.files.get(path) ?? "";
  if (!receipts.has(messageId)) {
    receipts.set(messageId, content.length);
  }
  // A receipt extends the file but supplies no user-turn text to the terminal matcher.
  state.files.set(path, `${content}\n`);
  state.unwritten.delete(seat);
}

function transcriptPort(state: EdgeState): TranscriptPort {
  return {
    keepsTranscript: (seat: SeatName): boolean => !state.withoutTranscript.has(seat),
    locate: (seat: SeatName, _sessionId?: string): TranscriptSource | undefined => locateIn(state, seat),
    size: (path: string): number | undefined => {
      guardRead(state);
      return state.files.get(path)?.length;
    },
    countMatches: (path: string, range: MatchRange): number => countMatchesIn(state, path, range),
    normalize: (text: string): string => text.replaceAll(WHITESPACE_RUN, " ").trim(),
  };
}

/**
 * The transcript files a seat's agent writes, in memory: the disk edge the messaging service confirms a
 * paste against. A messaging test over the real submit service lives where the root's wiring is in reach,
 * in `server/`, and uses this as its disk.
 */

export interface TranscriptEdgeMemory extends TranscriptPort {
  /** The agent writes this text into the seat's transcript, creating the file on the first write. */
  append(seat: SeatName, text: string): void;
  /** The external program records receipt of this exact native frame id. */
  recordReceipt(seat: SeatName, messageId: string): void;
  /** The provider keeps no transcript for this seat. */
  markWithoutTranscript(seat: SeatName): void;
  /** The seat's provider keeps a transcript, but nothing is known of its file until the agent first writes it. */
  markNotWrittenYet(seat: SeatName): void;
  /**
   * No transcript can be attributed to the seat until `revealTranscript` (no declaration names its provider yet,
   * or discovery cannot tell its file from a neighbour's), though its file may already hold turns and the agent
   * keeps writing to it.
   */
  hideTranscript(seat: SeatName): void;
  revealTranscript(seat: SeatName): void;
  /** The agent starts a new session (`/clear`): later writes go to a new file, and the old one stays as it was. */
  startNewSession(seat: SeatName): void;
  /** Every later read throws, as an unreadable disk would. */
  breakReads(): void;
  repairReads(): void;
  /** Runs once, at the next read: the moment something else gets to act while a caller is still reading. */
  beforeNextRead(run: () => void): void;
}

export function createTranscriptEdgeMemory(): TranscriptEdgeMemory {
  const state: EdgeState = {
    files: new Map(),
    receiptOffsets: new Map(),
    withoutTranscript: new Set(),
    unwritten: new Set(),
    hidden: new Set(),
    sessions: new Map(),
    isReadBroken: false,
    beforeRead: undefined,
  };

  return {
    recordReceipt: (seat: SeatName, messageId: string): void => recordReceipt(state, seat, messageId),
    append: (seat: SeatName, text: string): void => {
      state.files.set(pathOf(state, seat), `${state.files.get(pathOf(state, seat)) ?? ""}${text}\n`);
      state.unwritten.delete(seat);
    },
    markWithoutTranscript: (seat: SeatName): void => {
      state.withoutTranscript.add(seat);
    },
    markNotWrittenYet: (seat: SeatName): void => {
      state.unwritten.add(seat);
    },
    hideTranscript: (seat: SeatName): void => {
      state.hidden.add(seat);
    },
    revealTranscript: (seat: SeatName): void => {
      state.hidden.delete(seat);
    },
    startNewSession: (seat: SeatName): void => {
      state.sessions.set(seat, (state.sessions.get(seat) ?? 0) + 1);
    },
    breakReads: (): void => {
      state.isReadBroken = true;
    },
    repairReads: (): void => {
      state.isReadBroken = false;
    },
    beforeNextRead: (run: () => void): void => {
      state.beforeRead = run;
    },
    ...transcriptPort(state),
  };
}
