import type { GridSize } from "#kernel/grid-size.ts";
import type { ReplayStep, TerminalReplay } from "./terminal-holder.port.ts";

/*
 * The replay the memory holder keeps for each terminal (20-terminal-holder.md section 5): the bytes the
 * terminal read since its last checkpoint, and the resizes between them, capped from the front.
 */

/** A replay entry: a chunk with the offset at its end, or a resize with the offset it came at. */
type ReplayEntry =
  | { readonly kind: "output"; readonly bytes: Uint8Array; readonly endOffset: number }
  | { readonly kind: "resize"; readonly size: GridSize; readonly atOffset: number };

function trimFront(state: ReplayState, front: ReplayEntry & { readonly kind: "output" }, cap: number): void {
  const excess = state.heldBytes - cap;
  if (front.bytes.byteLength <= excess) {
    state.entries.shift();
    state.heldBytes -= front.bytes.byteLength;
    state.startOffset = front.endOffset;
  } else {
    state.entries[0] = { ...front, bytes: front.bytes.slice(excess) };
    state.heldBytes -= excess;
    state.startOffset += excess;
  }
  state.isTruncated = true;
  state.checkpoint = undefined;
  state.checkpointOffset = undefined;
}

/** One terminal's replay and its count of bytes read. */
export interface ReplayState {
  /** The size the kept part starts at: the checkpoint's while one is held. */
  baseSize: GridSize;
  checkpoint: Uint8Array | undefined;
  checkpointOffset: number | undefined;
  entries: ReplayEntry[];
  heldBytes: number;
  /** The offset of the first byte kept. */
  startOffset: number;
  endOffset: number;
  isTruncated: boolean;
}

/** Drops the oldest bytes past the cap. A resize left at the front becomes the size the replay opens at. */
export function trimToCap(state: ReplayState, cap: number): void {
  if (state.heldBytes <= cap) {
    return;
  }
  let [front] = state.entries;
  while (front !== undefined && (state.heldBytes > cap || front.kind === "resize")) {
    if (front.kind === "resize") {
      state.baseSize = front.size;
      state.entries.shift();
    } else {
      trimFront(state, front, cap);
    }
    [front] = state.entries;
  }
}

export function checkpointRefusal(state: ReplayState, offset: number): string | undefined {
  if (offset > state.endOffset) {
    return `the checkpoint's offset ${offset} lies past the ${state.endOffset} bytes read`;
  }
  if (state.checkpointOffset !== undefined && offset < state.checkpointOffset) {
    return `the checkpoint at ${offset} is older than the one held, at ${state.checkpointOffset}`;
  }
  if (offset < state.startOffset) {
    return `the checkpoint at ${offset} precedes the oldest byte the replay keeps, at ${state.startOffset}`;
  }
  return undefined;
}

/** Drops what the checkpoint stands for: chunks that end by its offset, resizes that came by it, and a chunk's covered front. */
export function dropCovered(state: ReplayState, offset: number): void {
  let [front] = state.entries;
  while (front !== undefined) {
    if (front.kind === "resize" && front.atOffset <= offset) {
      state.entries.shift();
    } else if (front.kind === "output" && front.endOffset <= offset) {
      state.entries.shift();
      state.heldBytes -= front.bytes.byteLength;
    } else {
      if (front.kind === "output") {
        const covered = offset - (front.endOffset - front.bytes.byteLength);
        if (covered > 0) {
          state.entries[0] = { ...front, bytes: front.bytes.slice(covered) };
          state.heldBytes -= covered;
        }
      }
      return;
    }
    [front] = state.entries;
  }
}

export function replayOf(state: ReplayState): TerminalReplay {
  const steps: ReplayStep[] = [];
  if (state.checkpoint !== undefined) {
    steps.push({ kind: "output", bytes: state.checkpoint });
  }
  for (const entry of state.entries) {
    if (entry.kind === "output") {
      steps.push({ kind: "output", bytes: entry.bytes });
    } else {
      steps.push({ kind: "resize", size: entry.size });
    }
  }
  return { size: state.baseSize, steps, isTruncated: state.isTruncated };
}
