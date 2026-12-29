import type { Workspace } from "@seatd/protocol/workspace.types";
import type { DeclarationRepository } from "#features/declarations/declaration.repository.ts";
import type { StoredDeclaration } from "#features/declarations/declaration.types.ts";
import { corruptFailure } from "#features/declarations/declarations-failure.service.ts";
import type { DoneRepository } from "#features/done/done.repository.ts";
import type {
  RenameCause,
  SeatRenameFailure,
  SeatRenameOutcome,
  SeatRenaming,
} from "#features/names/seat-renaming.port.ts";
import type { SeatSessionNames } from "#features/names/seat-session-names.port.ts";
import type { EpisodeRepository } from "#features/seats/episode.repository.ts";
import type { SeatNameFold, SeatRenameRefusal, SeatService } from "#features/seats/seat.service.ts";
import type { WorkspaceRepository } from "#features/workspaces/workspace.repository.ts";
import { workspaceWithSeatRenamed } from "#features/workspaces/workspace-panes.service.ts";
import type { Logger } from "#kernel/logger.port.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import { newSeatNameRefusal, newSeatNameRefusalReason, type SeatName } from "#kernel/seat-name.ts";

/*
 * A seat's rename and everything that follows its name (docs/architecture.md sections 3 to 5): the seat service
 * calls a running seat by its new name, the workspace panes that show it are rewritten, a caller's rename names the
 * seat's harness session too, and once a renamed seat's process ends its declaration moves to the new name, so its
 * next episode runs under it. A declared seat that is not running is renamed in its declaration, one whose process has
 * exited and whose row `list` still shows included. A seat that is still starting is renamed once it has started.
 */

interface SeatRenamesParts {
  readonly renamed?: ((seat: SeatName) => void) | undefined;
  readonly seats: SeatService;
  readonly declarations: DeclarationRepository;
  readonly workspaces: WorkspaceRepository;
  /** Names a running seat's harness session; absent, no session is named. */
  readonly sessions?: SeatSessionNames | undefined;
  readonly logger: Logger;
  /** The longest name a new seat may have under the daemon's root, as its inbox socket allows; absent, 64 bytes. */
  readonly nameMaxBytes?: number | undefined;
  now(): number;
}

function failureOf(refusal: SeatRenameRefusal): SeatRenameFailure {
  if (refusal.kind === "nameRefused") {
    return { kind: "nameRefused", reason: newSeatNameRefusalReason(refusal.refusal) };
  }
  return refusal;
}

/**
 * Moves `declaration` to `to`, unless `to` has one of its own, in one write, so a refused write leaves it under its
 * old name alone. Answers whether it moved.
 */
function moveDeclaration(
  parts: Pick<SeatRenamesParts, "declarations" | "now">,
  declaration: StoredDeclaration,
  to: SeatName,
): boolean {
  return parts.declarations.move(declaration.seat, { ...declaration, seat: to, updatedAt: parts.now() });
}

/**
 * Runs one step that follows a rename already kept. The rename took effect and is answered so, whatever the step
 * does, so a step that throws is logged rather than reported as the rename's failure.
 */
function afterRename<T>(
  parts: Pick<SeatRenamesParts, "logger">,
  step: {
    readonly what: string;
    readonly rename: { readonly from: SeatName; readonly to: SeatName };
    run(): T;
  },
): T | undefined {
  try {
    return step.run();
  } catch (stepError) {
    parts.logger.warn(`a renamed seat's ${step.what} could not follow its rename`, {
      ...step.rename,
      error: stepError,
    });
    return undefined;
  }
}

function savePanes(
  parts: Pick<SeatRenamesParts, "workspaces" | "logger">,
  change: {
    readonly workspace: Workspace;
    readonly renamed: Workspace;
    readonly rename: { readonly from: SeatName; readonly to: SeatName };
  },
): void {
  const { workspace, renamed, rename } = change;
  const stored = afterRename(parts, {
    what: "workspace panes",
    rename,
    run: () => parts.workspaces.put({ workspace: renamed, expectedRevision: workspace.revision }),
  });
  if (stored !== undefined && stored !== "saved") {
    parts.logger.warn("a workspace's panes kept a renamed seat's old name", {
      workspace: workspace.id,
      stored,
      ...rename,
    });
  }
}

/**
 * Every workspace pane that shows `from`, or `seat`, the name a running seat was launched under, shows `to`, each
 * workspace saved at its next revision. A workspace the store will not read or save keeps the old name, and is logged.
 */
function renamePanes(
  parts: Pick<SeatRenamesParts, "workspaces" | "logger">,
  change: { readonly seat: SeatName; readonly from: SeatName; readonly to: SeatName },
): void {
  const { seat, from, to } = change;
  const rename = { from, to };
  const workspaces =
    afterRename(parts, { what: "workspaces", rename, run: () => parts.workspaces.list() }) ?? [];
  for (const workspace of workspaces) {
    const renamed = workspaceWithSeatRenamed(workspace, { from: [seat, from], to });
    if (renamed !== undefined) {
      savePanes(parts, { workspace, renamed, rename });
    }
  }
}

function renameDeclared(
  parts: SeatRenamesParts,
  rename: {
    readonly from: SeatName;
    readonly to: SeatName;
    /** The seat of an exited process whose row `list` still shows, which goes once the rename is kept. */
    readonly exited?: SeatName | undefined;
  },
): Result<SeatRenameOutcome, SeatRenameFailure> {
  const { from, to, exited } = rename;
  const declared = parts.declarations.get(from);
  if (declared === undefined) {
    return err({ kind: "seatGone", seat: from });
  }
  const refusal = newSeatNameRefusal(to, parts.nameMaxBytes);
  if (refusal !== undefined) {
    return err({ kind: "nameRefused", reason: newSeatNameRefusalReason(refusal) });
  }
  if (from === to) {
    return ok({ seat: to, from, to, isSessionNamed: false });
  }
  // The exited seat's own names are free to it: its row still answers to them.
  const isTaken = parts.seats.isNameTaken(to) && (exited === undefined || parts.seats.seatOf(to) !== exited);
  if (isTaken) {
    return err({ kind: "nameTaken", name: to });
  }
  if (!declared.ok) {
    return err(corruptFailure(declared.error));
  }
  if (!moveDeclaration(parts, declared.value, to)) {
    return err({ kind: "nameTaken", name: to });
  }
  if (exited !== undefined) {
    parts.seats.forgetExited(exited);
  }
  renamePanes(parts, { seat: exited ?? from, from, to });
  return ok({ seat: to, from, to, isSessionNamed: false });
}

function renameRunning(
  parts: SeatRenamesParts,
  rename: { readonly seat: SeatName; readonly to: SeatName; readonly cause: RenameCause },
): Result<SeatRenameOutcome, SeatRenameFailure> {
  const { seat, to, cause } = rename;
  // A pipe seat's session is its caller's, so the caller's name for it moves no seat, and a rename writes nothing to it.
  const isPipe = parts.seats.isPipeSeat(seat);
  if (isPipe && cause === "session") {
    return err({ kind: "pipeSeat", seat });
  }
  const isOwnName = to === seat || to === parts.seats.nameOf(seat);
  if (!isOwnName && parts.declarations.has(to)) {
    return err({ kind: "nameTaken", name: to });
  }
  const renamed = parts.seats.rename(seat, to);
  if (!renamed.ok) {
    return err(failureOf(renamed.error));
  }
  const { from } = renamed.value;
  if (from === to) {
    return ok({ seat, from, to, isSessionNamed: false });
  }
  afterRename(parts, { what: "observers", rename: { from, to }, run: () => parts.renamed?.(seat) });
  renamePanes(parts, { seat, from, to });
  // A rename the session asked for keeps the person's own wording in the session (section 4).
  let isSessionNamed = false;
  if (cause === "caller" && !isPipe) {
    isSessionNamed =
      afterRename(parts, {
        what: "harness session",
        rename: { from, to },
        run: () => parts.sessions?.nameSession(seat, to),
      }) === true;
  }
  return ok({ seat, from, to, isSessionNamed });
}

/**
 * Once a renamed seat's process ended, its episode is recorded under the name the seat is called by, its keyed
 * messages (tagged and untagged) gain an alias under that name while keeping their original accepted address so
 * retries under either name still match, and its declaration moves there, so its next start, a resume after a drain
 * or a reboot among them, runs under that name.
 */
function foldRenamedSeat(
  parts: Pick<SeatRenamesParts, "declarations" | "logger" | "now"> & {
    readonly episodes: Pick<EpisodeRepository, "renameSeat">;
    readonly results?: Pick<DoneRepository, "renameRecipient"> | undefined;
  },
  fold: SeatNameFold,
): void {
  parts.episodes.renameSeat(fold.episode, fold.name);
  parts.results?.renameRecipient(fold.episode, fold.name);
  const declared = parts.declarations.get(fold.seat);
  if (declared === undefined) {
    return;
  }
  if (!declared.ok) {
    parts.logger.warn("a renamed seat's declaration stays under its old name: it cannot be read", {
      seat: fold.seat,
      name: fold.name,
      reason: declared.error.reason,
    });
  } else if (!moveDeclaration(parts, declared.value, fold.name)) {
    parts.logger.warn("a renamed seat's declaration stays under its old name: the new one is declared", {
      seat: fold.seat,
      name: fold.name,
    });
  }
}

/** Seat renames, by a caller or by a person who renamed the seat's session. */
function createSeatRenames(parts: SeatRenamesParts): SeatRenaming {
  return {
    rename: async (
      name: SeatName,
      change: { readonly to: SeatName; readonly cause: RenameCause },
    ): Promise<Result<SeatRenameOutcome, SeatRenameFailure>> => {
      const asked = parts.seats.seatOf(name);
      // A seat that is ending may have a restart waiting on it, which starts from the declaration as it stands.
      if (!parts.seats.isEnding(asked)) {
        await parts.seats.awaitSpawns(asked);
      }
      const seat = parts.seats.seatOf(name);
      if (parts.seats.summary(seat) === undefined) {
        return renameDeclared(parts, { from: name, to: change.to });
      }
      // A seat renamed while it ran is declared under the name it was called by.
      const declared = parts.seats.nameOf(seat);
      const hasSettled = !(parts.seats.isAlive(seat) || parts.seats.isEnding(seat));
      if (hasSettled && parts.declarations.has(declared)) {
        return renameDeclared(parts, { from: declared, to: change.to, exited: seat });
      }
      return renameRunning(parts, { seat, ...change });
    },
  };
}

export type { SeatRenamesParts };
export { createSeatRenames, foldRenamedSeat };
