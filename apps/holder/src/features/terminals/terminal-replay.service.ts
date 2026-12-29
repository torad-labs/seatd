import { err, ok, type Result } from "@seatd/host/result";
import { compactFront } from "#kernel/front-list.ts";
import type { CheckpointOrder, GridSize, ReplaySnapshot, TerminalRefusal } from "./terminal.types.ts";

/*
 * One terminal's replay: the last checkpoint, then every chunk read after its offset and every
 * resize after it, in order, up to the cap. Past the cap the oldest bytes go, the replay is marked truncated, and
 * the checkpoint goes with them, since the bytes between it and what is kept are gone. A new checkpoint makes the
 * replay whole again. The cap counts chunk bytes only.
 */

/** A chunk with the offset at its end, or a resize with the offset it came at. */
type StoredEntry =
  | { readonly kind: "chunk"; readonly bytes: Uint8Array; readonly endOffset: number }
  | { readonly kind: "resize"; readonly size: GridSize; readonly atOffset: number };

const COMPACT_AFTER_ENTRIES = 1024;

interface ReplayState {
  readonly capBytes: number;
  /** The size at the start of what is kept: the checkpoint's while one is held. */
  baseSize: GridSize;
  screen: Uint8Array | undefined;
  checkpointOffset: number | undefined;
  entries: StoredEntry[];
  /** The first entry still kept: the ones before it are dropped. */
  head: number;
  /** The chunk bytes in the kept entries. */
  heldBytes: number;
  /** The offset of the first byte kept, which is the checkpoint's while nothing after it was dropped. */
  startOffset: number;
  /** Every byte the terminal has read. */
  endOffset: number;
  isTruncated: boolean;
}

/** Drops the front of the oldest chunk, or all of it, so the chunks come nearer the cap. */
function _trimChunk(state: ReplayState, front: StoredEntry & { readonly kind: "chunk" }): void {
  const excess = state.heldBytes - state.capBytes;
  if (front.bytes.byteLength <= excess) {
    state.head += 1;
    state.heldBytes -= front.bytes.byteLength;
    state.startOffset = front.endOffset;
  } else {
    // A copy, so the dropped front of a large chunk is not kept alive by the part that stays.
    state.entries[state.head] = { ...front, bytes: front.bytes.slice(excess) };
    state.heldBytes -= excess;
    state.startOffset += excess;
  }
  state.isTruncated = true;
  state.screen = undefined;
  state.checkpointOffset = undefined;
}

/**
 * Drops the oldest kept entry, or the front of the oldest chunk, until the chunks fit the cap. A resize left at the
 * front then comes before every byte kept, so it becomes the size the replay opens at.
 */
function _trimToCap(state: ReplayState): void {
  if (state.heldBytes <= state.capBytes) {
    return;
  }
  let front = state.entries[state.head];
  while (front !== undefined && (state.heldBytes > state.capBytes || front.kind === "resize")) {
    if (front.kind === "resize") {
      state.baseSize = front.size;
      state.head += 1;
    } else {
      _trimChunk(state, front);
    }
    front = state.entries[state.head];
  }
  compactFront(state, COMPACT_AFTER_ENTRIES);
}

function _checkpointRefusal(state: ReplayState, offset: number): TerminalRefusal | undefined {
  if (offset > state.endOffset) {
    return { reason: `the checkpoint's offset ${offset} lies past the ${state.endOffset} bytes read` };
  }
  if (state.checkpointOffset !== undefined && offset < state.checkpointOffset) {
    return { reason: `the checkpoint at ${offset} is older than the one held, at ${state.checkpointOffset}` };
  }
  if (offset < state.startOffset) {
    return {
      reason: `the checkpoint at ${offset} precedes the oldest byte the replay keeps, at ${state.startOffset}`,
    };
  }
  return undefined;
}

/** Drops the front entry if the checkpoint stands for all of it. True when it did, and the next may be covered too. */
function _dropIfCovered(state: ReplayState, front: StoredEntry, offset: number): boolean {
  if (front.kind === "resize") {
    if (front.atOffset > offset) {
      return false;
    }
    state.head += 1;
    return true;
  }
  if (front.endOffset <= offset) {
    state.head += 1;
    state.heldBytes -= front.bytes.byteLength;
    return true;
  }
  const covered = offset - (front.endOffset - front.bytes.byteLength);
  if (covered > 0) {
    // A checkpoint inside a chunk: the chunk's tail, past the offset, is what the screen has not drawn.
    state.entries[state.head] = { ...front, bytes: front.bytes.slice(covered) };
    state.heldBytes -= covered;
  }
  return false;
}

/** Drops what the checkpoint stands for: chunks that end at or before its offset, and resizes that came by it. */
function _dropCoveredEntries(state: ReplayState, offset: number): void {
  let front = state.entries[state.head];
  while (front !== undefined && _dropIfCovered(state, front, offset)) {
    front = state.entries[state.head];
  }
  compactFront(state, COMPACT_AFTER_ENTRIES);
}

function _snapshot(state: ReplayState): ReplaySnapshot {
  return {
    size: state.baseSize,
    isTruncated: state.isTruncated,
    screen: state.screen,
    entries: state.entries.slice(state.head),
  };
}

/** One terminal's replay and its count of bytes read. */
export interface TerminalReplay {
  /** A chunk the terminal read. Kept by reference: chunks are never changed after they are read. */
  chunkRead(chunk: Uint8Array): void;
  resized(size: GridSize): void;
  checkpoint(order: CheckpointOrder): Result<void, TerminalRefusal>;
  snapshot(): ReplaySnapshot;
  /** The bytes the terminal has read since it started. */
  offset(): number;
}

export interface TerminalReplayOptions {
  /** `SEATD_HOLDER_REPLAY_BYTES`: the most chunk bytes kept after the checkpoint. */
  readonly capBytes: number;
  /** The terminal's size at its start. */
  readonly size: GridSize;
}

export function createTerminalReplay(options: TerminalReplayOptions): TerminalReplay {
  const state: ReplayState = {
    capBytes: options.capBytes,
    baseSize: options.size,
    screen: undefined,
    checkpointOffset: undefined,
    entries: [],
    head: 0,
    heldBytes: 0,
    startOffset: 0,
    endOffset: 0,
    isTruncated: false,
  };
  return {
    chunkRead: (chunk: Uint8Array): void => {
      if (chunk.byteLength === 0) {
        return;
      }
      state.endOffset += chunk.byteLength;
      state.entries.push({ kind: "chunk", bytes: chunk, endOffset: state.endOffset });
      state.heldBytes += chunk.byteLength;
      _trimToCap(state);
    },
    resized: (size: GridSize): void => {
      const last = state.entries.at(-1);
      if (state.entries.length > state.head && last?.kind === "resize" && last.atOffset === state.endOffset) {
        // Two resizes with no output between them: the later one is the size the output after them meets.
        state.entries[state.entries.length - 1] = { ...last, size };
        return;
      }
      state.entries.push({ kind: "resize", size, atOffset: state.endOffset });
    },
    checkpoint: (order: CheckpointOrder): Result<void, TerminalRefusal> => {
      const refusal = _checkpointRefusal(state, order.offset);
      if (refusal !== undefined) {
        return err(refusal);
      }
      _dropCoveredEntries(state, order.offset);
      state.screen = order.screen;
      state.checkpointOffset = order.offset;
      state.baseSize = order.size;
      state.startOffset = order.offset;
      state.isTruncated = false;
      return ok();
    },
    snapshot: (): ReplaySnapshot => _snapshot(state),
    offset: (): number => state.endOffset,
  };
}
