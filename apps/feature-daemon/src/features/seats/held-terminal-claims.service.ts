import {
  type Entry,
  finish,
  type Holding,
  receive,
  type Unclaimed,
} from "./held-terminal-entries.service.ts";
import type { SeatProcess } from "./seat-launcher.port.ts";
import type { HeldTerminal, HolderConnection } from "./terminal-holder.port.ts";

/*
 * The terminals the holder speaks of that no entry of this daemon holds yet (20-terminal-holder.md section 6): a
 * spawn not yet answered here may claim one, so what the holder says of them is kept, and they are let go, while a
 * spawn is pending. Once none is, what no spawn claimed belongs to no terminal of this daemon's.
 */

/** What the holder said about a terminal no entry holds, kept only while a spawn may yet claim it. */
export function unclaimedOf(holding: Holding, id: number): Unclaimed | undefined {
  const { state } = holding;
  if (state.pendingSpawns === 0) {
    return undefined;
  }
  const found = state.unclaimed.get(id);
  if (found !== undefined) {
    return found;
  }
  const kept: Unclaimed = { chunks: [], exit: undefined };
  state.unclaimed.set(id, kept);
  return kept;
}

/** Only a complete replay establishes a checkpointable offset. */
export function replayOffset(terminal: HeldTerminal): number | undefined {
  if (terminal.replay.isTruncated) {
    return undefined;
  }
  return terminal.offset;
}

/** A gap can arrive in the same socket read as the spawn reply, before the seat has claimed its process. */
export function markGap(holding: Holding, id: number): void {
  const entry = holding.state.entries.get(id);
  if (entry !== undefined) {
    entry.offset = undefined;
    entry.gapListener?.();
    return;
  }
  const kept = unclaimedOf(holding, id);
  if (kept !== undefined) {
    kept.hasGap = true;
  }
}

/** A new terminal's entry takes what the holder said about it before its spawn was answered. */
export function claim(holding: Holding, entry: Entry): SeatProcess {
  const kept = holding.state.unclaimed.get(entry.id);
  holding.state.unclaimed.delete(entry.id);
  if (kept?.hasGap === true) {
    entry.offset = undefined;
  }
  for (const chunk of kept?.chunks ?? []) {
    receive(entry, chunk);
  }
  if (kept?.exit !== undefined) {
    finish(entry, kept.exit);
  }
  return entry.process;
}

/** Whether this daemon holds the terminal, let it go while the connection was down, or leaves it on purpose. */
export function isTracked(holding: Holding, id: number): boolean {
  const { state } = holding;
  return state.entries.has(id) || state.released.has(id) || state.left.has(id);
}

/** Lets go of a terminal the holder lists that no entry of this daemon holds. */
export function releaseUntracked(
  holding: Holding,
  untracked: { readonly connection: HolderConnection; readonly id: number },
): void {
  const { connection, id } = untracked;
  holding.deps.logger.warn("releasing an untracked terminal on the holder after reconnect", { terminal: id });
  connection.release(id);
}

/**
 * Once no spawn is pending, what no entry claimed belongs to no terminal of this daemon's: what the holder said of
 * it is dropped, and a terminal it listed on reconnect that no spawn claimed is let go.
 */
export function dropUnclaimed(holding: Holding): void {
  const { state } = holding;
  if (state.pendingSpawns > 0) {
    return;
  }
  state.unclaimed.clear();
  const untracked = [...state.untracked];
  state.untracked.clear();
  const { connection, isDetached } = state;
  if (connection === undefined || isDetached) {
    return;
  }
  for (const id of untracked.filter((candidate) => !isTracked(holding, candidate))) {
    releaseUntracked(holding, { connection, id });
  }
}
