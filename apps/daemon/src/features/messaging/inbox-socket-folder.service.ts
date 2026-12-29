import type { Logger } from "#kernel/logger.port.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { InboxFolder } from "./inbox-folder.port.ts";
import type { InboxSeat } from "./inbox-seats.port.ts";

interface TrackedSocket {
  readonly aliases: Set<string>;
}

interface FolderOpsDeps {
  readonly folder: InboxFolder;
  readonly logger: Logger;
}

interface FolderOpsState {
  readonly sockets: ReadonlyMap<SeatName, TrackedSocket>;
  isPrepared: boolean;
}

function isEntryInUse(state: FolderOpsState, name: string): boolean {
  for (const [key, socket] of state.sockets) {
    if (key === name || socket.aliases.has(name)) {
      return true;
    }
  }
  return false;
}

/** Prepares `<root>/inbox` and removes leftover entries not owned by a live socket; retries on failure. */
function prepareInboxFolder(deps: FolderOpsDeps, state: FolderOpsState): boolean {
  const prepared = deps.folder.prepare();
  if (!prepared.ok) {
    deps.logger.error("the inbox folder could not be prepared", { ...prepared.error });
    return false;
  }
  state.isPrepared = true;
  const left = deps.folder.entries();
  if (left.ok) {
    for (const name of left.value) {
      if (!isEntryInUse(state, name)) {
        deps.folder.remove(name);
      }
    }
  }
  return true;
}

/** Confirms a leftover `<seat>.sock` is dead and not in use, then unlinks it before bind. */
async function clearStaleSocket(
  deps: FolderOpsDeps,
  state: FolderOpsState,
  target: { readonly seat: InboxSeat; readonly path: string },
): Promise<boolean> {
  const { seat, path } = target;
  if (isEntryInUse(state, seat.key)) {
    return false;
  }
  const existing = deps.folder.entries();
  if (!(existing.ok && existing.value.includes(seat.key))) {
    return true;
  }
  const probe = deps.folder.isSocketAlive;
  if (probe !== undefined) {
    try {
      const isAlive = (await probe(path)) === true;
      if (isAlive) {
        deps.logger.warn("refusing to unlink live inbox socket before bind", { seat: seat.key, path });
        return false;
      }
    } catch (error) {
      deps.logger.warn("inbox socket liveness check failed; skipping bind", { seat: seat.key, path, error });
      return false;
    }
  }
  const removed = deps.folder.remove(seat.key);
  if (!removed.ok) {
    deps.logger.warn("could not unlink stale inbox socket before bind", { seat: seat.key, ...removed.error });
    return false;
  }
  return true;
}

/** Unlinks the names the seat is no longer called by. */
function unlinkAliases(deps: FolderOpsDeps, seat: InboxSeat, socket: TrackedSocket): void {
  for (const alias of [...socket.aliases]) {
    if (!seat.names.includes(alias)) {
      deps.folder.remove(alias);
      socket.aliases.delete(alias);
    }
  }
}

/** Links the names the seat is called by besides its key. */
function linkAliases(deps: FolderOpsDeps, seat: InboxSeat, socket: TrackedSocket): void {
  for (const alias of seat.names) {
    if (alias !== seat.key && !socket.aliases.has(alias)) {
      const linked = deps.folder.link(alias, seat.key);
      if (linked.ok) {
        socket.aliases.add(alias);
      } else {
        deps.logger.warn("the inbox alias could not be linked", { seat: seat.key, alias, ...linked.error });
      }
    }
  }
}

export { clearStaleSocket, linkAliases, prepareInboxFolder, unlinkAliases };
